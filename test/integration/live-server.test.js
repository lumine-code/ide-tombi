const { describe, before, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { LiveLspClient, fileUri, positionParams } = require("../../spec/helpers/live-lsp-client");
const { writeFixture, applyEdits } = require("../../spec/helpers/fixture");
const { findTombi } = require("../../spec/helpers/server-resolver");

describe("ide-tombi official Tombi server", () => {
  let client, disposable, rootPath, fixture, adapter, serverPath;

  before(
    async () => {
      serverPath = await findTombi();
    },
    { timeout: 30000 },
  );

  beforeEach(
    async () => {
      if (!serverPath) return;

      const pkg = await lumine.packages.activatePackage("ide-tombi");
      lumine.config.set("ide-tombi.serverPath", serverPath);
      lumine.config.set("ide-tombi.offline", true);
      disposable = pkg.mainModule.consumeIde({
        registerAdapter(value) {
          adapter = value;
          return { dispose() {} };
        },
      });
      rootPath = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "ide-tombi-live-"));
      fixture = writeFixture(rootPath);
      client = new LiveLspClient(adapter, rootPath);
    },
    { timeout: 30000 },
  );
  afterEach(
    async () => {
      if (!serverPath) return;
      await client?.stop();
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
      await fs.promises.rm(rootPath, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100,
      });
    },
    { timeout: 30000 },
  );

  const open = async (source) => {
    fs.writeFileSync(fixture.filePath, source);
    await client.start();
    const uri = fileUri(fixture.filePath);
    client.open(uri, "toml", source);
    // The actual editor also negotiates pull diagnostics. A request is the
    // document-open barrier and gives assertions current, versioned reports.
    await client.request("textDocument/diagnostic", { textDocument: { uri } });
    return uri;
  };
  const diagnostics = (uri) => client.request("textDocument/diagnostic", { textDocument: { uri } });

  it(
    "validates schemas and clears diagnostics after a UTF-16 document change",
    { timeout: 30000 },
    async (t) => {
      if (!serverPath) return t.skip("Set TOMBI_PATH or install Tombi on PATH.");
      const source = 'theme = "dark"\n"😀żółć" = "wrong"\n';
      const uri = await open(source);
      const report = await diagnostics(uri);
      const mismatch = report.items.find(({ code }) => code === "jsonschema/type-mismatch");
      assert.ok(mismatch.message.includes("Integer"));
      assert.deepEqual(mismatch.range, {
        start: { line: 1, character: 11 },
        end: { line: 1, character: 18 },
      });
      assert.equal(client.initializeResult.capabilities.positionEncoding, "utf-16");
      assert.equal(client.initializeResult.serverInfo.name, "Tombi LSP");
      if (process.env.TOMBI_VERSION)
        assert.equal(client.initializeResult.serverInfo.version, process.env.TOMBI_VERSION);
      client.change(uri, 'theme = "dark"\n"😀żółć" = 3\n', 2);
      assert.deepEqual((await diagnostics(uri)).items, []);
    },
  );

  it("reports duplicate keys independently of schemas", { timeout: 30000 }, async (t) => {
    if (!serverPath) return t.skip("Set TOMBI_PATH or install Tombi on PATH.");
    const uri = await open('theme = "dark"\ntheme = "light"\n');
    const report = await diagnostics(uri);
    assert.ok(report.items.length > 0);
    assert.equal(
      report.items.some(({ message }) => /duplicate|defined|conflict/i.test(message)),
      true,
    );
  });

  it(
    "returns an enum completion whose real edit preserves surrounding Unicode",
    { timeout: 30000 },
    async (t) => {
      if (!serverPath) return t.skip("Set TOMBI_PATH or install Tombi on PATH.");
      const source = '"😀żółć" = 3\ntheme = "d"\n';
      const uri = await open(source);
      const result = await client.request("textDocument/completion", positionParams(uri, 1, 10));
      const dark = (result.items || result).find(({ label }) => label === '"dark"');
      assert.ok(dark.documentation.value.includes("Choose a display theme"));
      assert.equal(applyEdits(source, [dark.textEdit]), '"😀żółć" = 3\ntheme = "dark"\n');
    },
  );

  it(
    "serves hover documentation and navigation to the schema's actual key",
    { timeout: 30000 },
    async (t) => {
      if (!serverPath) return t.skip("Set TOMBI_PATH or install Tombi on PATH.");
      const uri = await open('theme = "dark"\n');
      const hover = await client.request("textDocument/hover", positionParams(uri, 0, 2));
      assert.ok(hover.contents.value.includes("Choose a display theme"));
      assert.ok(hover.contents.value.includes('"light"'));
      const response = await client.request(
        "textDocument/typeDefinition",
        positionParams(uri, 0, 2),
      );
      const location = Array.isArray(response) ? response[0] : response;
      assert.ok(location.uri.includes("fixture.schema.json"));
      const schemaLines = fs.readFileSync(fixture.schemaPath, "utf8").split("\n");
      const { start, end } = location.range;
      assert.equal(schemaLines[start.line].slice(start.character, end.character), '"theme"');
    },
  );

  it(
    "returns hierarchical symbols, folding ranges and nonempty semantic tokens",
    { timeout: 30000 },
    async (t) => {
      if (!serverPath) return t.skip("Set TOMBI_PATH or install Tombi on PATH.");
      const uri = await open('theme = "dark"\n\n[section]\nitem = 1\n');
      const symbols = await client.request("textDocument/documentSymbol", {
        textDocument: { uri },
      });
      assert.ok(symbols.map(({ name }) => name).includes("theme"));
      const section = symbols.find(({ name }) => name === "section");
      assert.deepEqual(
        section.children.map(({ name }) => name),
        ["item"],
      );
      const tokens = await client.request("textDocument/semanticTokens/full", {
        textDocument: { uri },
      });
      assert.ok(tokens.data.length > 0);
      assert.equal(tokens.data.length % 5, 0);
      const folds = await client.request("textDocument/foldingRange", { textDocument: { uri } });
      assert.equal(
        folds.some(({ startLine, endLine }) => startLine === 2 && endLine >= 3),
        true,
      );
    },
  );

  it(
    "applies formatter edits without corrupting astral characters or accents",
    { timeout: 30000 },
    async (t) => {
      if (!serverPath) return t.skip("Set TOMBI_PATH or install Tombi on PATH.");
      const source = 'theme="dark"\n"😀żółć"=3\n\n[section]\nitem=1\n';
      const uri = await open(source);
      const edits = await client.request("textDocument/formatting", {
        textDocument: { uri },
        options: { tabSize: 8, insertSpaces: false },
      });
      assert.equal(
        applyEdits(source, edits),
        'theme = "dark"\n"😀żółć" = 3\n\n[section]\nitem = 1\n',
      );
    },
  );

  it(
    "preserves project configuration precedence over editor fallbacks",
    { timeout: 30000 },
    async (t) => {
      if (!serverPath) return t.skip("Set TOMBI_PATH or install Tombi on PATH.");
      fs.appendFileSync(
        path.join(rootPath, "tombi.toml"),
        '\n[format.rules]\nstring-quote-style = "single"\n',
      );
      lumine.config.set("ide-tombi.tomlVersion", "v1.1.0");
      const source = 'theme="dark"\n';
      const uri = await open(source);
      const status = await client.request("tombi/getStatus", { uri });
      assert.ok(status.configPath.includes("tombi.toml"));
      const edits = await client.request("textDocument/formatting", {
        textDocument: { uri },
        options: { tabSize: 2, insertSpaces: true },
      });
      assert.equal(applyEdits(source, edits), "theme = 'dark'\n");
    },
  );

  it(
    "uses editor schema associations when no project configuration exists",
    { timeout: 30000 },
    async (t) => {
      if (!serverPath) return t.skip("Set TOMBI_PATH or install Tombi on PATH.");
      fs.unlinkSync(path.join(rootPath, "tombi.toml"));
      lumine.config.set("ide-tombi.schemaAssociations", [
        { path: fixture.schemaPath, include: ["**/fixture.toml"] },
      ]);
      const uri = await open('theme = "invalid"\n');
      const report = await diagnostics(uri);
      assert.equal(
        report.items.some(({ message }) => /enum|allowed|value/i.test(message)),
        true,
      );
      client.change(uri, 'theme = "dark"\n', 2);
      assert.deepEqual((await diagnostics(uri)).items, []);
      const hover = await client.request("textDocument/hover", positionParams(uri, 0, 2));
      assert.ok(hover.contents.value.includes("Choose a display theme"));
    },
  );

  it(
    "leaves unsupported rename, signature help and code lens unavailable",
    { timeout: 30000 },
    async (t) => {
      if (!serverPath) return t.skip("Set TOMBI_PATH or install Tombi on PATH.");
      const uri = await open('theme = "dark"\n');
      const capabilities = client.initializeResult.capabilities;
      assert.equal(capabilities.renameProvider, undefined);
      assert.equal(capabilities.signatureHelpProvider, undefined);
      assert.equal(capabilities.codeLensProvider, undefined);
      await assert.rejects(
        client.request("textDocument/rename", { ...positionParams(uri, 0, 2), newName: "mode" }),
        { message: /Method not found/ },
      );
    },
  );
});
