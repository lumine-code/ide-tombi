const { mock, describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const {
  resolver,
  serverContext,
  installContext,
  serverApi,
} = require("../../spec/helpers/server-resolver");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");

const register = (main, service = {}) => {
  let adapter;
  const registration = { dispose: mock.fn() };
  const disposable = main.consumeIde({
    registerAdapter(value) {
      adapter = value;
      return registration;
    },
    ...service,
  });
  return { adapter, registration, disposable };
};

describe("ide-tombi adapter", () => {
  let main, adapter, disposable;
  beforeEach(async () => {
    const pkg = await lumine.packages.activatePackage("ide-tombi");
    main = pkg.mainModule;
    ({ adapter, disposable } = register(main));
  });
  afterEach(async () => {
    disposable?.dispose();
    for (const key of [
      "serverPath",
      "offline",
      "tomlVersion",
      "formatterLineWidth",
      "schemaAssociations",
    ])
      lumine.config.unset(`ide-tombi.${key}`);
    await lumine.packages.deactivatePackage("ide-tombi");
  });

  it("registers TOML with the shared client and root-scoped sessions", () => {
    assert.equal(adapter.id, "ide-tombi");
    assert.deepEqual(adapter.grammarScopes, ["source.toml"]);
    assert.equal(adapter.languageId, "toml");
    assert.equal(adapter.sessionScope, "project-root");
    assert.deepEqual(adapter.settingsKeyPaths, ["ide-tombi"]);
    assert.deepEqual(adapter.restartKeyPaths, ["ide-tombi.serverPath", "ide-tombi.offline"]);
    assert.ok(typeof adapter.installServer === "function");
    assert.ok(typeof adapter.latestServerVersion === "function");
    assert.equal(adapter.managedServer, undefined);
  });

  it("returns the exact provider-edge disposable", () => {
    const edge = register(main);
    assert.equal(edge.disposable, edge.registration);
    edge.disposable.dispose();
    assert.equal(edge.registration.dispose.mock.callCount(), 1);
  });

  it("leaves native defaults and project settings with Tombi", () => {
    assert.deepEqual(adapter.getSettings(), { tombi: {} });
    assert.equal(adapter.getWorkspaceConfiguration, undefined);
  });

  it("sends native kebab-case fallback options without client-only settings", () => {
    const schemas = [{ path: "https://example.com/app.json", include: ["app.toml"] }];
    lumine.config.set("ide-tombi.tomlVersion", "v1.1.0");
    lumine.config.set("ide-tombi.formatterLineWidth", 120);
    lumine.config.set("ide-tombi.schemaAssociations", schemas);
    lumine.config.set("ide-tombi.offline", true);
    assert.deepEqual(adapter.getSettings(), {
      tombi: { "toml-version": "v1.1.0", format: { rules: { "line-width": 120 } }, schemas },
    });
  });

  it("launches the configured executable with the project cwd and native stdio", async () => {
    lumine.config.set("ide-tombi.serverPath", process.execPath);
    lumine.config.set("ide-tombi.offline", true);
    assert.deepEqual(await adapter.resolveServer(serverContext({ rootPath: specDirectory })), {
      command: process.execPath,
      args: ["lsp", "--offline"],
      cwd: specDirectory,
      transport: "stdio",
    });
  });

  it("normalizes native absolute schema paths without rewriting remote URLs", () => {
    const absolute = path.join(specDirectory, "schema with spaces.json");
    lumine.config.set("ide-tombi.schemaAssociations", [
      { path: absolute, include: ["app.toml"] },
      { path: "https://example.com/schema.json", include: ["app.toml"] },
    ]);
    assert.deepEqual(
      adapter.getSettings().tombi.schemas.map(({ path: schemaPath }) => schemaPath),
      [pathToFileURL(absolute).href, "https://example.com/schema.json"],
    );
  });

  it("warns once and drops paths the editor configuration cannot resolve", (t) => {
    t.mock.method(lumine.notifications, "addWarning", () => {});
    lumine.config.set("ide-tombi.schemaAssociations", [
      { path: "relative-only/spec-schema.json", include: ["app.toml"] },
    ]);
    assert.deepEqual(adapter.getSettings(), { tombi: {} });
    assert.deepEqual(adapter.getSettings(), { tombi: {} });
    assert.equal(lumine.notifications.addWarning.mock.callCount(), 1);
    assert.ok(
      lumine.notifications.addWarning.mock.calls.at(-1).arguments[1].detail.includes("tombi.toml"),
    );
  });

  it("reports a missing server through the hub", async (t) => {
    t.mock.method(resolver, "select", async () => null);
    const reportMissingServer = mock.fn();
    const edge = register(main, { reportMissingServer });
    assert.equal(
      await edge.adapter.resolveServer(serverContext({ rootPath: specDirectory })),
      null,
    );
    assert.equal(reportMissingServer.mock.callCount(), 1);
    assert.equal(reportMissingServer.mock.calls.at(-1).arguments[0], "ide-tombi");
    assert.ok(reportMissingServer.mock.calls.at(-1).arguments[1].description.includes("Tombi"));
    edge.disposable.dispose();
  });

  it("rejects a bad explicit path instead of silently using another server", async () => {
    lumine.config.set("ide-tombi.serverPath", path.join(specDirectory, "missing-tombi"));
    await assert.rejects(
      adapter.resolveServer(
        serverContext({
          rootPath: specDirectory,
          managedServer: { binaryPath: process.execPath },
        }),
      ),
    );
  });

  it("offers one accurate background tip", () => {
    const tips = main.provideBackgroundTips();
    assert.equal(tips.packageName, "ide-tombi");
    assert.equal(tips.tips.length, 1);
    assert.ok(tips.tips[0].includes("#:schema"));
  });

  it("reloads the consumer generation and returns a fresh registration", async () => {
    const first = main;
    disposable.dispose();
    disposable = null;
    await lumine.packages.deactivatePackage("ide-tombi");
    await lumine.packages.unloadPackage("ide-tombi");
    await lumine.packages.loadPackage("ide-tombi");
    const pkg = await lumine.packages.activatePackage("ide-tombi");
    main = pkg.mainModule;
    assert.notEqual(main, first);
    ({ adapter, disposable } = register(main));
    assert.equal(adapter.id, "ide-tombi");
    assert.equal(main.provideBackgroundTips().packageName, "ide-tombi");
  });

  it("exposes only supported feature switches", () => {
    const { configSchema } = require("../../package.json");
    assert.deepEqual(Object.keys(configSchema.features.properties), [
      "diagnostics",
      "autocomplete",
      "hover",
      "definition",
      "references",
      "symbols",
      "format",
      "codeActions",
      "inlayHints",
      "semanticTokens",
    ]);
    for (const [name, definition] of Object.entries(configSchema.features.properties)) {
      assert.equal(definition.default, true);
      assert.equal(lumine.config.get(`ide-tombi.features.${name}`), true);
    }
  });
});

describe("ide-tombi server resolution and installation", () => {
  let server, directory;
  beforeEach(async () => {
    await lumine.packages.activatePackage("ide-tombi");
    server = require("../../lib/server");
    directory = fs.mkdtempSync(
      path.join(fs.realpathSync.native(os.tmpdir()), "ide-tombi-install-"),
    );
  });
  afterEach(async () => {
    await lumine.packages.deactivatePackage("ide-tombi");
    await fs.promises.rm(directory, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  });

  it("returns null when the executable is absent", async (t) => {
    t.mock.method(resolver, "select", async () => null);
    assert.equal(await server.resolveServer(serverContext(), ""), null);
  });

  it("rejects a directory selected as an executable", async () => {
    await assert.rejects(server.resolveServer(serverContext(), directory), {
      message: /must name a file/,
    });
  });

  it("names only upstream native release targets and exact versioned archives", () => {
    const targets = {
      "win32-x64": "x86_64-pc-windows-msvc.zip",
      "win32-arm64": "aarch64-pc-windows-msvc.zip",
      "darwin-x64": "x86_64-apple-darwin.tar.gz",
      "darwin-arm64": "aarch64-apple-darwin.tar.gz",
      "linux-x64": "x86_64-unknown-linux-musl.tar.gz",
      "linux-arm64": "aarch64-unknown-linux-musl.tar.gz",
      "linux-arm": "arm-unknown-linux-gnueabihf.tar.gz",
    };
    for (const [key, target] of Object.entries(targets)) {
      const [platform, arch] = key.split("-");
      assert.equal(
        server.assetFor({ platform, arch, version: "v1.7.1" }),
        `tombi-cli-1.7.1-${target}`,
      );
    }
    assert.equal(server.assetFor({ platform: "linux", arch: "ia32", version: "1.7.1" }), null);
    assert.equal(server.assetFor({ platform: "linux", arch: "x64", version: "../invalid" }), null);
  });

  const installerApi = (digest = `sha256:${"a".repeat(64)}`) => {
    const name = server.assetFor({
      platform: process.platform,
      arch: process.arch,
      version: "1.7.1",
    });
    const release = {
      version: "1.7.1",
      assets: [{ name, url: "https://example.com/archive", digest }],
    };
    return {
      latestGithubRelease: mock.fn(async () => release),
      githubReleaseByTag: mock.fn(async () => release),
      setServerInstallationStatus: mock.fn(),
      downloadFile: mock.fn(async (_url, destination) => {
        const nested = path.join(destination, "tombi-cli", "bin");
        fs.mkdirSync(nested, { recursive: true });
        fs.writeFileSync(
          path.join(nested, process.platform === "win32" ? "tombi.exe" : "tombi"),
          "binary",
        );
        fs.writeFileSync(path.join(destination, "LICENSE"), "upstream license");
      }),
      makeFileExecutable: mock.fn(async () => {}),
    };
  };

  it("verifies the selected release digest and preserves the archive tree", async () => {
    const api = installerApi();
    const installed = await server.installServer(
      installContext({ storagePath: directory, version: "1.7.1", api }),
    );
    assert.ok(
      api.githubReleaseByTag.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, ["tombi-toml/tombi", "v1.7.1"]),
      ),
    );
    assert.ok(
      api.downloadFile.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [
          "https://example.com/archive",
          directory,
          {
            type: process.platform === "win32" ? "zip" : "gzip-tar",
            digest: `sha256:${"a".repeat(64)}`,
          },
        ]),
      ),
    );
    assert.equal(fs.existsSync(path.join(directory, installed.binary)), true);
    assert.equal(fs.readFileSync(path.join(directory, "LICENSE"), "utf8"), "upstream license");
    assert.equal(installed.version, "1.7.1");
    assert.ok(
      api.makeFileExecutable.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [path.join(directory, installed.binary)]),
      ),
    );
  });

  it("refuses an unverified archive before downloading", async () => {
    const api = installerApi("");
    await assert.rejects(server.installServer(installContext({ storagePath: directory, api })), {
      message: /SHA256/,
    });
    assert.equal(api.downloadFile.mock.callCount(), 0);
  });

  it("refuses a release missing the expected target", async () => {
    const api = installerApi();
    const result = { version: "1.7.1", assets: [] };
    api.latestGithubRelease.mock.mockImplementation(async () => result);
    await assert.rejects(server.installServer(installContext({ storagePath: directory, api })), {
      message: /does not publish/,
    });
    assert.equal(api.downloadFile.mock.callCount(), 0);
  });

  it("rejects an archive without the executable", async () => {
    const api = installerApi();
    api.downloadFile.mock.mockImplementation(async () => {});
    await assert.rejects(server.installServer(installContext({ storagePath: directory, api })), {
      message: /does not contain/,
    });
  });

  it("reports the latest stable upstream version through the hub API", async () => {
    const api = installerApi();
    assert.equal(await server.latestServerVersion(serverApi(api)), "1.7.1");
    assert.ok(
      api.latestGithubRelease.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, ["tombi-toml/tombi"]),
      ),
    );
  });
});
