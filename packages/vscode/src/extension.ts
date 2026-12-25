// Preflight for VS Code: review the fixes inline, the way Copilot Edits shows changes.
// The CLI decides every fix (deterministic, no AI); this extension only shows them and applies
// what you accept. Each proposed block is editable before you accept it.
import * as vscode from "vscode";
import { exec } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseCliJson, problemsFrom, summaryOf, type Problem } from "./results";
import { applyAll, blockState, changeEdited, findLine, removedHint, revertEdits, scmLabel, shift, type PlanChange, type ReviewPlan, type Segment } from "./model";

type State = "pending" | "accepted" | "declined";

interface Session {
  plan: ReviewPlan;
  root: string;
  projectArg: string;
  cli: string;
  state: Map<string, State>;
  /** Segments per document (uri string). */
  segments: Map<string, Segment[]>;
  guardUri: vscode.Uri | null;
  guardCreated: boolean;
  /** Each manual step's line as it read when the review started, to find it again as lines move. */
  manualAnchors: string[];
}

let session: Session | null = null;
let applying = 0;
/** Text each document will have once our own first edit lands: that event must not move the blocks. */
const expected = new Map<string, string>();
const changed = new vscode.EventEmitter<void>();

const added = vscode.window.createTextEditorDecorationType({
  backgroundColor: new vscode.ThemeColor("diffEditor.insertedTextBackground"),
  overviewRulerColor: new vscode.ThemeColor("editorOverviewRuler.addedForeground"),
  overviewRulerLane: vscode.OverviewRulerLane.Left,
  rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
});
const addedLine = vscode.window.createTextEditorDecorationType({
  isWholeLine: true,
  backgroundColor: new vscode.ThemeColor("diffEditor.insertedLineBackground"),
});
const removed = vscode.window.createTextEditorDecorationType({});
// a block you changed before accepting it: yellow, like a modified line in a diff gutter
const edited = vscode.window.createTextEditorDecorationType({
  backgroundColor: new vscode.ThemeColor("preflight.editedBackground"),
  overviewRulerColor: new vscode.ThemeColor("editorOverviewRuler.modifiedForeground"),
  overviewRulerLane: vscode.OverviewRulerLane.Left,
  rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
});
const editedLine = vscode.window.createTextEditorDecorationType({
  isWholeLine: true,
  backgroundColor: new vscode.ThemeColor("preflight.editedLineBackground"),
});
// a problem only a person can fix (a leaked key): red, never edited by Preflight
const manualLine = vscode.window.createTextEditorDecorationType({
  isWholeLine: true,
  backgroundColor: new vscode.ThemeColor("preflight.manualLineBackground"),
  overviewRulerColor: new vscode.ThemeColor("editorOverviewRuler.errorForeground"),
  overviewRulerLane: vscode.OverviewRulerLane.Right,
});

let secrets: vscode.SecretStorage | null = null;
const problems = vscode.languages.createDiagnosticCollection("preflight");
const output = vscode.window.createOutputChannel("Preflight");

export function activate(ctx: vscode.ExtensionContext) {
  const tree = new ChangesTree();
  const scm = new ReviewScm();
  secrets = ctx.secrets;
  ctx.subscriptions.push(
    problems,
    output,
    vscode.commands.registerCommand("preflight.check", () => runAttacks("check").catch(showError)),
    vscode.commands.registerCommand("preflight.scan", () => runAttacks("scan").catch(showError)),
    vscode.commands.registerCommand("preflight.setGeminiKey", () => setGeminiKey().catch(showError)),
    vscode.commands.registerCommand("preflight.clearGeminiKey", async () => {
      await ctx.secrets.delete("preflight.geminiApiKey");
      vscode.window.showInformationMessage("Preflight: Gemini API key removed from VS Code's secret storage.");
    }),
    scm,
    vscode.window.registerTreeDataProvider("preflight.changes", tree),
    vscode.languages.registerCodeLensProvider({ scheme: "file" }, new Lenses()),
    vscode.workspace.registerTextDocumentContentProvider("preflight-original", { provideTextDocumentContent: (u) => originals.get(u.query) ?? "" }),
    vscode.commands.registerCommand("preflight.review", () => startReview().catch(showError)),
    vscode.commands.registerCommand("preflight.accept", (...xs: unknown[]) => decideMany(idsOf(xs), "accepted").catch(showError)),
    vscode.commands.registerCommand("preflight.decline", (...xs: unknown[]) => decideMany(idsOf(xs), "declined").catch(showError)),
    vscode.commands.registerCommand("preflight.edit", (x: unknown) => editChange(idOf(x))),
    vscode.commands.registerCommand("preflight.compare", (x: unknown) => compare(idOf(x))),
    vscode.commands.registerCommand("preflight.reveal", (id: string) => reveal(id)),
    vscode.commands.registerCommand("preflight.acceptAll", () => decideAll("accepted").catch(showError)),
    vscode.commands.registerCommand("preflight.declineAll", () => decideAll("declined").catch(showError)),
    vscode.commands.registerCommand("preflight.verify", () => rerun()),
    vscode.commands.registerCommand("preflight.noop", () => {}),
    vscode.commands.registerCommand("preflight.openManual", (i: number) => openManual(i)),
    vscode.workspace.onDidChangeTextDocument(onEdit),
    vscode.window.onDidChangeVisibleTextEditors(() => paint()),
    changed.event(() => {
      paint();
      tree.refresh();
      scm.refresh();
      vscode.commands.executeCommand("setContext", "preflight.reviewing", Boolean(session && pending().length));
    }),
  );
}

export function deactivate() {}

// ---------------- check / scan: results in the Problems panel ----------------

/** The --ai flags for the provider chosen in Settings, and the environment the CLI needs for it. */
async function aiFlags(): Promise<{ flags: string; env: Record<string, string>; label: string }> {
  const cfg = vscode.workspace.getConfiguration("preflight");
  const ai = cfg.get<string>("ai") ?? "off";
  const model = cfg.get<string>("aiModel") ?? "";
  const m = model ? ` --ai-model ${quote(model)}` : "";
  if (ai === "local") return { flags: ` --ai local${m}`, env: {}, label: "local model" };
  if (ai === "gemini") {
    const key = (await secrets?.get("preflight.geminiApiKey")) ?? process.env.GEMINI_API_KEY ?? "";
    if (!key) {
      const pick = await vscode.window.showWarningMessage("Preflight: the AI review is set to Gemini, but no API key is stored.", "Set Gemini API key", "Run without AI");
      if (pick === "Set Gemini API key") {
        await setGeminiKey();
        return aiFlags();
      }
      return { flags: "", env: {}, label: "no AI" };
    }
    // the key goes to the CLI process's environment only: never on the command line or in a file
    return { flags: ` --ai gemini${m}`, env: { GEMINI_API_KEY: key }, label: "Gemini" };
  }
  return { flags: "", env: {}, label: "no AI" };
}

async function setGeminiKey() {
  const key = await vscode.window.showInputBox({ prompt: "Gemini API key for Preflight's AI review (kept in VS Code's secret storage)", password: true, ignoreFocusOut: true });
  if (!key) return;
  await secrets?.store("preflight.geminiApiKey", key.trim());
  vscode.window.showInformationMessage("Preflight: Gemini API key stored. Set preflight.ai to gemini to use it.");
}

async function runAttacks(kind: "check" | "scan") {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) throw new Error("Open the project folder first.");
  const picked = await pickProject(folder.uri.fsPath);
  if (picked === undefined) return;
  const projectAbs = path.resolve(folder.uri.fsPath, picked);
  const { cli, root } = cliCommand(projectAbs, folder.uri.fsPath);
  const projectArg = (path.relative(root, projectAbs) || ".").split(path.sep).join("/");
  if (!(await saveIfDirty())) return;
  const ai = await aiFlags();
  const app = vscode.workspace.getConfiguration("preflight").get<string>("appCommand") || "npm run dev";
  const cmd =
    kind === "check"
      ? `${cli} check --project ${quote(projectArg)} --cmd ${quote(app)} --json${ai.flags}`
      : `${cli} scan ${quote(projectArg)} --json${ai.flags}`;
  output.appendLine(`$ ${cmd}`);
  const title = kind === "check" ? `Preflight: starting your app and attacking it against the $0 mock (${ai.label})…` : `Preflight: scanning (${ai.label})…`;
  const report = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title }, () => runReport(cmd, root, ai.env));
  showProblems(projectAbs, problemsFrom(report as never));
  const summary = summaryOf(report as never);
  output.appendLine(summary);
  const pick = await vscode.window.showInformationMessage(`Preflight ${kind}: ${summary}. Details are in the Problems panel.`, "Open Problems", ...(kind === "check" ? ["Fix with review"] : []));
  if (pick === "Open Problems") vscode.commands.executeCommand("workbench.actions.view.problems");
  if (pick === "Fix with review") vscode.commands.executeCommand("preflight.review");
}

function runReport(cmd: string, cwd: string, env: Record<string, string>): Promise<unknown> {
  return new Promise((resolve, reject) => {
    exec(cmd, { cwd, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ...env, FORCE_COLOR: "0" } }, (err, stdout, stderr) => {
      for (const l of stderr.split(/\r?\n/).filter(Boolean)) output.appendLine(l);
      const r = parseCliJson(stdout);
      if (r) return resolve(r); // exit code 1 means "something failed": the report is still the answer
      reject(new Error(`Preflight CLI failed: ${(stderr || err?.message || stdout).trim().split("\n").slice(-4).join(" ")}`));
    });
  });
}

function showProblems(projectAbs: string, list: Problem[]) {
  problems.clear();
  const by = new Map<string, vscode.Diagnostic[]>();
  const LEVEL = { error: vscode.DiagnosticSeverity.Error, warning: vscode.DiagnosticSeverity.Warning, info: vscode.DiagnosticSeverity.Information, hint: vscode.DiagnosticSeverity.Hint };
  for (const p of list) {
    const file = path.resolve(projectAbs, p.file);
    const line = Math.max(0, p.line - 1);
    const d = new vscode.Diagnostic(new vscode.Range(line, 0, line, 500), p.message, LEVEL[p.level]);
    d.source = p.source === "attack" ? "Preflight (live attack)" : p.source === "ai" ? "Preflight (AI pointer)" : "Preflight (scan)";
    by.set(file, [...(by.get(file) ?? []), d]);
  }
  for (const [file, ds] of by) problems.set(vscode.Uri.file(file), ds);
}

// ---------------- starting a review ----------------

async function startReview() {
  if (session && pending().length) {
    const pick = await vscode.window.showWarningMessage("A Preflight review is still open.", "Decline what is left and start over", "Cancel");
    if (pick !== "Decline what is left and start over") return;
    await decideAll("declined");
  }
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) throw new Error("Open the project folder first.");
  const picked = await pickProject(folder.uri.fsPath);
  if (picked === undefined) return;
  // Run the CLI from the repo that holds it, which may sit below the folder open in VS Code.
  const projectAbs = path.resolve(folder.uri.fsPath, picked);
  const { cli, root } = cliCommand(projectAbs, folder.uri.fsPath);
  const projectArg = (path.relative(root, projectAbs) || ".").split(path.sep).join("/");
  if (!(await saveIfDirty())) return;

  const plan = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: "Preflight: planning fixes from the last check…" },
    () => runJson<ReviewPlan>(`${cli} fix --project ${quote(projectArg)} --plan-json --style ${vscode.workspace.getConfiguration("preflight").get<string>("fixStyle") === "helper" ? "helper" : "inline"}`, root),
  );
  if (plan.format !== "preflight-review/1") throw new Error("This version of the Preflight CLI is not supported. Update both together.");
  if (!plan.usedCheck) {
    const pick = await vscode.window.showWarningMessage(
      "No `preflight check` run found, so these fixes come from the static scan only. Run a check first for live evidence?",
      "Run check in terminal",
      "Review anyway",
    );
    if (pick === "Run check in terminal") return terminal(root).sendText(`${cli} check --project ${quote(projectArg)}`);
    if (pick !== "Review anyway") return;
  }
  if (!plan.changes.length) {
    const manual = plan.manual.length ? ` ${plan.manual.length} manual step${plan.manual.length === 1 ? "" : "s"} remain (see the Preflight panel).` : "";
    session = { plan, root, projectArg, cli, state: new Map(), segments: new Map(), guardUri: null, guardCreated: false, manualAnchors: await anchors(plan) };
    changed.fire();
    return void vscode.window.showInformationMessage(`Preflight: nothing to fix automatically.${manual}`);
  }

  // every file must still be exactly what the plan was computed from
  const docs = new Map<string, vscode.TextDocument>();
  for (const f of plan.files) {
    const uri = vscode.Uri.file(path.join(plan.project, f.file));
    const doc = await vscode.workspace.openTextDocument(uri);
    if (sha(doc.getText()) !== f.sha256) throw new Error(`${f.file} changed while Preflight was planning. Run the review again.`);
    docs.set(f.file, doc);
  }

  const s: Session = { plan, root, projectArg, cli, state: new Map(plan.changes.map((c) => [c.id, "pending" as State])), segments: new Map(), guardUri: null, guardCreated: false, manualAnchors: await anchors(plan) };
  if (plan.guard && plan.changes.some((c) => c.needsGuard)) {
    s.guardUri = vscode.Uri.file(path.join(plan.project, plan.guard.file));
    if (plan.guard.create) {
      await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(s.guardUri.fsPath)));
      await vscode.workspace.fs.writeFile(s.guardUri, Buffer.from(plan.guard.content, "utf8"));
      s.guardCreated = true;
    }
  }

  const edit = new vscode.WorkspaceEdit();
  for (const [file, doc] of docs) {
    const mine = plan.changes.filter((c) => c.file === file).flatMap((c) => c.edits.map((e) => ({ ...e, changeId: c.id })));
    const { text, segments } = applyAll(doc.getText(), mine);
    s.segments.set(doc.uri.toString(), segments);
    expected.set(doc.uri.toString(), text);
    originals.set(doc.uri.toString(), doc.getText());
    for (const e of mine) edit.replace(doc.uri, new vscode.Range(doc.positionAt(e.pos), doc.positionAt(e.end)), e.text);
  }
  session = s;
  await withApplying(() => vscode.workspace.applyEdit(edit));

  const first = plan.changes[0];
  await reveal(first.id);
  changed.fire();
  await vscode.commands.executeCommand("workbench.view.scm");
  vscode.window.showInformationMessage(
    `Preflight proposes ${plan.changes.length} change${plan.changes.length === 1 ? "" : "s"}, listed in Source Control under Preflight. ✓ keeps one, ✗ puts the original back; type in a green block to edit it (it turns yellow). Nothing is saved until you decide.`,
  );
}

async function pickProject(root: string): Promise<string | undefined> {
  const setting = vscode.workspace.getConfiguration("preflight").get<string>("project");
  if (setting) return setting;
  const found = await vscode.workspace.findFiles("**/preflight.config.json", "**/node_modules/**", 10);
  const dirs = [...new Set(found.map((u) => path.relative(root, path.dirname(u.fsPath)) || "."))];
  if (dirs.length === 1) return dirs[0];
  if (dirs.length > 1) return vscode.window.showQuickPick(dirs, { placeHolder: "Which project should Preflight fix?" });
  return ".";
}

/** The command that runs the CLI, and the folder to run it in: the nearest package.json, walking up
 * from the project, that has a "preflight" script (the Preflight repo), else the workspace folder. */
function cliCommand(projectAbs: string, workspaceRoot: string): { cli: string; root: string } {
  const setting = vscode.workspace.getConfiguration("preflight").get<string>("cliCommand");
  for (let dir = projectAbs; ; dir = path.dirname(dir)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
      if (pkg.scripts?.preflight) return { cli: setting || "pnpm -s preflight", root: dir };
    } catch {}
    if (path.dirname(dir) === dir) break;
  }
  if (setting) return { cli: setting, root: workspaceRoot };
  throw new Error(
    "Could not find the Preflight CLI: no package.json with a \"preflight\" script in this project or the folders above it. Open the Preflight repo folder in VS Code, or set preflight.cliCommand in Settings.",
  );
}

async function saveIfDirty(): Promise<boolean> {
  const dirty = vscode.workspace.textDocuments.filter((d) => d.isDirty && d.uri.scheme === "file");
  if (!dirty.length) return true;
  const pick = await vscode.window.showWarningMessage(`${dirty.length} file${dirty.length === 1 ? " has" : "s have"} unsaved changes. Save before Preflight plans its fixes?`, "Save all", "Cancel");
  if (pick !== "Save all") return false;
  return vscode.workspace.saveAll(false);
}

// ---------------- deciding ----------------

async function decide(id: string, to: "accepted" | "declined") {
  const s = session;
  if (!s || s.state.get(id) !== "pending") return;
  const change = s.plan.changes.find((c) => c.id === id)!;
  const uri = fileUri(change);
  const segs = s.segments.get(uri.toString()) ?? [];
  if (to === "declined") {
    const doc = await vscode.workspace.openTextDocument(uri);
    const edits = revertEdits(segs, id);
    s.segments.set(uri.toString(), segs.filter((x) => x.changeId !== id));
    const we = new vscode.WorkspaceEdit();
    for (const e of edits) we.replace(uri, new vscode.Range(doc.positionAt(e.start), doc.positionAt(e.end)), e.text);
    await vscode.workspace.applyEdit(we);
  } else {
    s.segments.set(uri.toString(), segs.filter((x) => x.changeId !== id));
  }
  s.state.set(id, to);
  await settleFile(uri);
  await settleGuard();
  changed.fire();
  if (!pending().length) await finished();
}

async function decideMany(ids: string[], to: "accepted" | "declined") {
  for (const id of ids) await decide(id, to);
}

async function decideAll(to: "accepted" | "declined") {
  if (!session) return;
  for (const c of pending()) await decide(c.id, to);
}

/** Saves a file once nothing in it waits for a decision. */
async function settleFile(uri: vscode.Uri) {
  const s = session!;
  if (s.plan.changes.some((c) => c.file === rel(uri) && s.state.get(c.id) === "pending")) return;
  const doc = await vscode.workspace.openTextDocument(uri);
  if (doc.isDirty) await doc.save();
}

/** The guard file stays if any change that uses it was accepted; it goes if all of them were declined. */
async function settleGuard() {
  const s = session!;
  if (!s.guardUri || !s.guardCreated) return;
  const users = s.plan.changes.filter((c) => c.needsGuard);
  if (users.some((c) => s.state.get(c.id) === "pending")) return;
  if (!users.some((c) => s.state.get(c.id) === "accepted")) {
    await vscode.workspace.fs.delete(s.guardUri).then(undefined, () => {});
    s.guardCreated = false;
  }
}

async function finished() {
  const s = session!;
  const accepted = s.plan.changes.filter((c) => s.state.get(c.id) === "accepted").length;
  const pick = await vscode.window.showInformationMessage(
    `Preflight: review done, ${accepted} of ${s.plan.changes.length} changes accepted.${accepted ? " Re-run the same attacks to prove them?" : ""}`,
    ...(accepted ? ["Re-run attacks"] : []),
  );
  if (pick === "Re-run attacks") rerun();
}

function rerun() {
  const s = session;
  const root = s?.root ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!root) return;
  vscode.workspace.saveAll(false).then(() => {
    if (!s) return void vscode.window.showInformationMessage("Preflight: start with Fix with review first.");
    const t = terminal(s.root);
    t.show();
    t.sendText(`${s.cli} verify --project ${quote(s.projectArg)}`);
  });
}

function editChange(id: string) {
  reveal(id, true);
  vscode.window.setStatusBarMessage("Preflight: type in the green block, then Accept. Your edit is what gets kept.", 6000);
}

async function compare(id: string) {
  const s = session;
  const change = s?.plan.changes.find((c) => c.id === id);
  if (!change) return;
  const uri = fileUri(change);
  const left = vscode.Uri.from({ scheme: "preflight-original", path: uri.path, query: uri.toString() });
  await vscode.commands.executeCommand("vscode.diff", left, uri, `${change.file}: original ↔ with Preflight's changes`);
}

async function reveal(id: string, select = false) {
  const s = session;
  const change = s?.plan.changes.find((c) => c.id === id);
  if (!change) return;
  const uri = fileUri(change);
  const doc = await vscode.workspace.openTextDocument(uri);
  const editor = await vscode.window.showTextDocument(doc, { preview: false });
  const seg = (s!.segments.get(uri.toString()) ?? []).filter((x) => x.changeId === id).sort((a, b) => a.start - b.start)[0];
  const pos = seg ? doc.positionAt(seg.start) : new vscode.Position(Math.max(0, change.line - 1), 0);
  editor.selection = select && seg ? new vscode.Selection(doc.positionAt(seg.start), doc.positionAt(seg.end)) : new vscode.Selection(pos, pos);
  editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
}

// ---------------- keeping blocks in place while you type ----------------

function onEdit(e: vscode.TextDocumentChangeEvent) {
  const key = e.document.uri.toString();
  if (expected.get(key) === e.document.getText()) {
    expected.delete(key);
    return;
  }
  if (!session || applying) return;
  const segs = session.segments.get(e.document.uri.toString());
  if (!segs?.length || !e.contentChanges.length) return;
  for (const c of [...e.contentChanges].sort((a, b) => b.rangeOffset - a.rangeOffset)) shift(segs, c.rangeOffset, c.rangeLength, c.text.length);
  changed.fire();
}

async function withApplying<T>(f: () => Thenable<T>): Promise<T> {
  applying++;
  try {
    return await f();
  } finally {
    applying--;
  }
}

// ---------------- drawing ----------------

function paint() {
  for (const editor of vscode.window.visibleTextEditors) {
    const segs = session?.segments.get(editor.document.uri.toString()) ?? [];
    const doc = editor.document;
    const inline: vscode.DecorationOptions[] = [];
    const lines: vscode.Range[] = [];
    const hints: vscode.DecorationOptions[] = [];
    const yellow: vscode.DecorationOptions[] = [];
    const yellowLines: vscode.Range[] = [];
    const full = doc.getText();
    for (const s of segs) {
      const change = session!.plan.changes.find((c) => c.id === s.changeId)!;
      const range = new vscode.Range(doc.positionAt(s.start), doc.positionAt(s.end));
      const mine = blockState(s, full) === "edited";
      const hover = new vscode.MarkdownString(
        `**Preflight: ${change.title}**${mine ? " · *edited by you: Accept keeps your version*" : ""}\n\nfixes: ${change.evidence}${s.original.trim() ? `\n\nreplaces:\n\n\`\`\`\n${s.original}\n\`\`\`` : ""}`,
      );
      (mine ? yellow : inline).push({ range, hoverMessage: hover });
      // whole new lines get a full-width highlight, like a diff
      const text = doc.getText(range);
      if (text.includes("\n")) {
        const first = range.start.character === 0 ? range.start.line : range.start.line + 1;
        const last = range.end.character === 0 ? range.end.line - 1 : range.end.line;
        for (let l = first; l <= last; l++) (mine ? yellowLines : lines).push(doc.lineAt(l).range);
      }
      const gone = removedHint(s.original);
      if (gone)
        hints.push({
          range: new vscode.Range(range.start, range.start),
          renderOptions: {
            before: {
              contentText: gone,
              textDecoration: "line-through; opacity: 0.75",
              color: new vscode.ThemeColor("gitDecoration.deletedResourceForeground"),
              backgroundColor: new vscode.ThemeColor("diffEditor.removedTextBackground"),
              margin: "0 0.5em 0 0",
            },
          },
        });
    }
    editor.setDecorations(added, inline);
    editor.setDecorations(addedLine, lines);
    editor.setDecorations(edited, yellow);
    editor.setDecorations(editedLine, yellowLines);
    editor.setDecorations(removed, hints);
    editor.setDecorations(manualLine, manualRanges(doc));
  }
}

class Lenses implements vscode.CodeLensProvider {
  onDidChangeCodeLenses = changed.event;
  provideCodeLenses(doc: vscode.TextDocument): vscode.CodeLens[] {
    const s = session;
    const segs = s?.segments.get(doc.uri.toString());
    if (!s || !segs) return [];
    const out: vscode.CodeLens[] = [];
    for (const change of s.plan.changes.filter((c) => s.state.get(c.id) === "pending" && c.file === rel(doc.uri))) {
      const first = segs.filter((x) => x.changeId === change.id).sort((a, b) => a.start - b.start)[0];
      if (!first) continue;
      const line = doc.positionAt(first.start).line;
      const at = new vscode.Range(line, 0, line, 0);
      out.push(
        new vscode.CodeLens(at, { title: "$(check) Accept", command: "preflight.accept", arguments: [change.id] }),
        new vscode.CodeLens(at, { title: "$(close) Decline", command: "preflight.decline", arguments: [change.id] }),
        new vscode.CodeLens(at, { title: "$(edit) Edit", command: "preflight.edit", arguments: [change.id] }),
        new vscode.CodeLens(at, { title: "$(diff) Compare", command: "preflight.compare", arguments: [change.id] }),
        new vscode.CodeLens(at, { title: `Preflight: ${change.title} · fixes: ${change.evidence}`, command: "preflight.noop" }),
      );
    }
    return out;
  }
}

// ---------------- side panel ----------------

type Node = { kind: "change"; change: PlanChange } | { kind: "manual"; text: string; file: string; line: number } | { kind: "header"; label: string; children: Node[] };

class ChangesTree implements vscode.TreeDataProvider<Node> {
  private emitter = new vscode.EventEmitter<void>();
  onDidChangeTreeData = this.emitter.event;
  refresh() {
    this.emitter.fire();
  }
  getChildren(node?: Node): Node[] {
    const s = session;
    if (!s) return [];
    if (node?.kind === "header") return node.children;
    if (node) return [];
    const out: Node[] = [{ kind: "header", label: `Changes (${pending().length} to review)`, children: s.plan.changes.map((change) => ({ kind: "change", change })) }];
    if (s.plan.manual.length) out.push({ kind: "header", label: `Manual (${s.plan.manual.length})`, children: s.plan.manual.map((m) => ({ kind: "manual", text: m.message, file: m.file, line: m.line })) });
    return out;
  }
  getTreeItem(node: Node): vscode.TreeItem {
    if (node.kind === "header") return Object.assign(new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.Expanded), { contextValue: "header" });
    if (node.kind === "manual") {
      const item = new vscode.TreeItem(`${node.file}:${node.line}`);
      item.description = node.text;
      item.tooltip = node.text;
      item.iconPath = new vscode.ThemeIcon("warning", new vscode.ThemeColor("problemsWarningIcon.foreground"));
      item.command = { title: "Open", command: "vscode.open", arguments: [vscode.Uri.file(path.join(session!.plan.project, node.file)), { selection: new vscode.Range(node.line - 1, 0, node.line - 1, 0) }] };
      return item;
    }
    const state = session!.state.get(node.change.id);
    const item = new vscode.TreeItem(node.change.title);
    item.description = `${node.change.file}:${node.change.line}`;
    item.tooltip = new vscode.MarkdownString(`**${node.change.title}**\n\nfixes: ${node.change.evidence}`);
    item.iconPath =
      state === "accepted"
        ? new vscode.ThemeIcon("check", new vscode.ThemeColor("testing.iconPassed"))
        : state === "declined"
          ? new vscode.ThemeIcon("close", new vscode.ThemeColor("disabledForeground"))
          : new vscode.ThemeIcon("circle-outline");
    item.contextValue = state === "pending" ? "pendingChange" : "decidedChange";
    item.command = { title: "Show", command: "preflight.reveal", arguments: [node.change.id] };
    (item as vscode.TreeItem & { changeId: string }).changeId = node.change.id;
    return item;
  }
}

// ---------------- Source Control view ----------------

/**
 * The review as a Source Control provider, next to Git: To review / Accepted / Declined / Fix yourself,
 * with ✓ and ✗ on each entry and the number left to review on the activity bar badge.
 */
class ReviewScm implements vscode.Disposable {
  private sc: vscode.SourceControl | null = null;
  private groups: Record<"review" | "accepted" | "declined" | "manual", vscode.SourceControlResourceGroup> | null = null;

  refresh() {
    const s = session;
    if (!s) return;
    if (!this.sc) {
      this.sc = vscode.scm.createSourceControl("preflight", "Preflight", vscode.Uri.file(s.plan.project));
      this.sc.inputBox.visible = false;
      this.sc.acceptInputCommand = { command: "preflight.acceptAll", title: "Accept all" };
      this.groups = {
        review: this.sc.createResourceGroup("review", "To review"),
        accepted: this.sc.createResourceGroup("accepted", "Accepted"),
        declined: this.sc.createResourceGroup("declined", "Declined"),
        manual: this.sc.createResourceGroup("manual", "Fix yourself"),
      };
      for (const g of Object.values(this.groups)) g.hideWhenEmpty = true;
    }
    const g = this.groups!;
    const entry = (c: PlanChange, state: State): vscode.SourceControlResourceState & { changeId: string } => {
      const text = state === "pending" ? currentText(c) : null;
      const mine = text != null && changeEdited(s.segments.get(fileUri(c).toString()) ?? [], c.id, text);
      const icon =
        state === "accepted"
          ? new vscode.ThemeIcon("check", new vscode.ThemeColor("testing.iconPassed"))
          : state === "declined"
            ? new vscode.ThemeIcon("close", new vscode.ThemeColor("disabledForeground"))
            : mine
              ? new vscode.ThemeIcon("edit", new vscode.ThemeColor("editorOverviewRuler.modifiedForeground"))
              : new vscode.ThemeIcon("diff-added", new vscode.ThemeColor("gitDecoration.addedResourceForeground"));
      return {
        changeId: c.id,
        // the path's last part is what the view shows as the name, the rest as the folder
        resourceUri: vscode.Uri.from({ scheme: "preflight-change", path: `/${c.file}/${scmLabel(c.title)}`, query: `change=${encodeURIComponent(c.id)}` }),
        command: { title: "Show", command: "preflight.reveal", arguments: [c.id] },
        contextValue: state === "pending" ? (mine ? "pendingEdited" : "pending") : state,
        decorations: {
          iconPath: icon,
          strikeThrough: state === "declined",
          faded: state === "declined",
          tooltip: `${c.title}${mine ? " (edited by you: ✓ keeps your version)" : ""}\nfixes: ${c.evidence}\n${c.file}:${c.line}`,
        },
      };
    };
    g.review.resourceStates = s.plan.changes.filter((c) => s.state.get(c.id) === "pending").map((c) => entry(c, "pending"));
    g.accepted.resourceStates = s.plan.changes.filter((c) => s.state.get(c.id) === "accepted").map((c) => entry(c, "accepted"));
    g.declined.resourceStates = s.plan.changes.filter((c) => s.state.get(c.id) === "declined").map((c) => entry(c, "declined"));
    g.manual.resourceStates = s.plan.manual.map((m, i) => ({
      resourceUri: vscode.Uri.from({ scheme: "preflight-manual", path: `/${m.file}/${scmLabel(`line ${m.line}: ${m.message.split(/[.:]/)[0]}`)}`, query: `manual=${i}` }),
      command: { title: "Open", command: "preflight.openManual", arguments: [i] },
      contextValue: "manual",
      decorations: { iconPath: new vscode.ThemeIcon("error", new vscode.ThemeColor("errorForeground")), tooltip: m.message },
    }));
    this.sc!.count = g.review.resourceStates.length;
  }

  dispose() {
    this.sc?.dispose();
  }
}

// ---------------- helpers ----------------

const originals = new Map<string, string>();

/** Commands get an id from a CodeLens, a tree node from the side panel, or Source Control entries. */
function idOf(x: unknown): string {
  if (typeof x === "string") return x;
  const n = x as { kind?: string; change?: PlanChange; changeId?: string; resourceUri?: vscode.Uri } | undefined;
  return n?.change?.id ?? n?.changeId ?? new URLSearchParams(n?.resourceUri?.query ?? "").get("change") ?? "";
}

/** Source Control passes the clicked entry, then every selected entry as an array. */
function idsOf(xs: unknown[]): string[] {
  const all = xs.flatMap((x) => (Array.isArray(x) ? x : [x])).map(idOf).filter(Boolean);
  return [...new Set(all)];
}

/** Each manual step's line text before the review, so it can be found after blocks move it. */
async function anchors(plan: ReviewPlan): Promise<string[]> {
  return Promise.all(
    plan.manual.map(async (m) => {
      try {
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(plan.project, m.file)));
        return m.line >= 1 && m.line <= doc.lineCount ? doc.lineAt(m.line - 1).text : "";
      } catch {
        return "";
      }
    }),
  );
}

/** Red lines: what only a person can fix, where it is now in this document. */
function manualRanges(doc: vscode.TextDocument): vscode.DecorationOptions[] {
  const s = session;
  if (!s || !doc.uri.fsPath.startsWith(s.plan.project)) return [];
  const lines = doc.getText().split(/\r?\n/);
  const out: vscode.DecorationOptions[] = [];
  s.plan.manual.forEach((m, i) => {
    if (rel(doc.uri) !== m.file) return;
    const line = findLine(lines, s.manualAnchors[i] ?? "", m.line - 1);
    if (line < 0) return;
    out.push({ range: doc.lineAt(line).range, hoverMessage: new vscode.MarkdownString(`**Preflight: fix this yourself**\n\n${m.message}`) });
  });
  return out;
}

async function openManual(i: number) {
  const s = session;
  const m = s?.plan.manual[i];
  if (!s || !m) return;
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(s.plan.project, m.file)));
  const line = Math.max(0, findLine(doc.getText().split(/\r?\n/), s.manualAnchors[i] ?? "", m.line - 1));
  const editor = await vscode.window.showTextDocument(doc, { preview: false });
  editor.selection = new vscode.Selection(line, 0, line, 0);
  editor.revealRange(new vscode.Range(line, 0, line, 0), vscode.TextEditorRevealType.InCenter);
}

/** Text of a change's file right now (open document if any), for the edited check. */
function currentText(c: PlanChange): string | null {
  const uri = fileUri(c).toString();
  return vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri)?.getText() ?? null;
}

function pending(): PlanChange[] {
  const s = session;
  return s ? s.plan.changes.filter((c) => s.state.get(c.id) === "pending") : [];
}

function fileUri(c: PlanChange) {
  return vscode.Uri.file(path.join(session!.plan.project, c.file));
}

function rel(uri: vscode.Uri) {
  return path.relative(session!.plan.project, uri.fsPath).split(path.sep).join("/");
}

function sha(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

function quote(s: string) {
  return /^[\w./\\:-]+$/.test(s) ? s : `"${s.replace(/"/g, '\\"')}"`;
}

function terminal(cwd: string) {
  vscode.window.terminals.find((x) => x.name === "Preflight")?.dispose();
  const t = vscode.window.createTerminal({ name: "Preflight", cwd });
  t.show();
  return t;
}

function runJson<T>(cmd: string, cwd: string): Promise<T> {
  return new Promise((resolve, reject) => {
    exec(cmd, { cwd, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, FORCE_COLOR: "0" } }, (err, stdout, stderr) => {
      const line = stdout.split(/\r?\n/).reverse().find((l) => l.trim().startsWith("{"));
      if (line) {
        try {
          return resolve(JSON.parse(line) as T);
        } catch {}
      }
      reject(new Error(`Preflight CLI failed (${cmd}): ${(stderr || err?.message || stdout).trim().split("\n").slice(-4).join(" ")}`));
    });
  });
}

function showError(e: unknown) {
  vscode.window.showErrorMessage(`Preflight: ${(e as Error).message}`);
}
