const { describe, before, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { writeFixture } = require("../../spec/helpers/fixture");
const { findTombi } = require("../../spec/helpers/server-resolver");

const waitForSession = async (service, editor) => {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const session = (await service.activeSessionsForEditor(editor)).find(
      ({ adapter }) => adapter.id === "ide-tombi",
    );
    if (session) return session;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Tombi session did not start: ${JSON.stringify(service.getLog("ide-tombi"))}`);
};

describe("ide-tombi through the real ide session", () => {
  let rootPath, editor, clientMain, service, originalProjects, serverPath;
  before(
    async () => {
      serverPath = await findTombi();
    },
    { timeout: 30000 },
  );

  beforeEach(
    async () => {
      if (!serverPath) return;

      originalProjects = lumine.project.getPaths();
      rootPath = fs.mkdtempSync(
        path.join(fs.realpathSync.native(os.tmpdir()), "ide-tombi-session-"),
      );
      const fixture = writeFixture(rootPath);
      fs.writeFileSync(fixture.filePath, 'theme="dark"\n"😀żółć"=3\n');
      lumine.project.setPaths([rootPath]);
      lumine.config.set("ide-tombi.serverPath", serverPath);
      lumine.config.set("ide-tombi.offline", true);
      await lumine.packages.activatePackage("language-toml");
      const clientPackage = await lumine.packages.activatePackage("ide");
      clientMain = clientPackage.mainModule;
      service = clientMain.provideIde();
      await lumine.packages.activatePackage("ide-tombi");
      editor = await lumine.workspace.open(fixture.filePath);
      await editor.whenGrammarSettled();
      assert.ok(
        service
          .adaptersForEditor(editor)
          .map(({ id }) => id)
          .includes("ide-tombi"),
      );
      await waitForSession(service, editor);
    },
    { timeout: 30000 },
  );
  afterEach(
    async () => {
      if (!serverPath) return;
      editor?.destroy();
      await lumine.packages.deactivatePackage("ide-tombi");
      await lumine.packages.deactivatePackage("ide");
      await lumine.packages.deactivatePackage("language-toml");
      lumine.config.unset("ide-tombi.serverPath");
      lumine.config.unset("ide-tombi.offline");
      lumine.config.unset("ide-tombi.features.format");
      lumine.project.setPaths(originalProjects);
      await fs.promises.rm(rootPath, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100,
      });
    },
    { timeout: 30000 },
  );

  it(
    "routes a TOML editor to Tombi and applies provider edits to its real buffer",
    { timeout: 30000 },
    async (t) => {
      if (!serverPath) return t.skip("Set TOMBI_PATH or install Tombi on PATH.");
      assert.equal(editor.getGrammar().scopeName, "source.toml");
      const session = await service.activeSessionForFeature(editor, "textDocument/formatting");
      assert.equal(session.adapter.id, "ide-tombi");
      assert.equal(session.state, "running");
      assert.equal(session.serverInfo.version, process.env.TOMBI_VERSION || "1.11.2");
      const edits = await clientMain.provideCodeFormatFile().formatEntireFile(editor);
      assert.ok(edits.length > 0);
      editor.transact(() => {
        for (const edit of [...edits].reverse())
          editor.setTextInBufferRange(edit.oldRange, edit.newText);
      });
      assert.equal(editor.getText(), 'theme = "dark"\n"😀żółć" = 3\n');
      lumine.config.set("ide-tombi.features.format", false);
      assert.equal(await service.activeSessionForFeature(editor, "textDocument/formatting"), null);
      assert.equal(session.state, "running");
    },
  );

  it(
    "routes hover and pull diagnostics through the editor's actual session",
    { timeout: 30000 },
    async (t) => {
      if (!serverPath) return t.skip("Set TOMBI_PATH or install Tombi on PATH.");
      const session = await service.activeSessionForEditor(editor);
      assert.equal(session.adapter.id, "ide-tombi");
      const uri = clientMain.manager.uriForEditor(editor);
      const hover = await service.request(editor, "textDocument/hover", {
        textDocument: { uri },
        position: { line: 0, character: 2 },
      });
      assert.ok(hover.contents.value.includes("Choose a display theme"));
      editor.setText('theme = "wrong"\n');
      const report = await service.request(editor, "textDocument/diagnostic", {
        textDocument: { uri },
      });
      assert.ok(report.items.length > 0);
      assert.equal(session.supports("textDocument/rename", editor), false);
    },
  );
});
