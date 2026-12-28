import * as vscode from "vscode";
import { execFile } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const DOCS_URL = "https://bun.sh/docs/installation";
const REFRESH_MS = 10000;

// ---------------------------------------------------------------------------
// Process helpers
// ---------------------------------------------------------------------------

function sh(cmd: string, args: string[], timeout = 5000): Promise<{ ok: boolean; out: string }> {
  const { promise, resolve } = Promise.withResolvers<{ ok: boolean; out: string }>();
  execFile(cmd, args, { timeout, windowsHide: true }, (err, stdout) =>
    resolve({ ok: !err, out: String(stdout || "").trim() })
  );
  return promise;
}

function shFile(file: string, args: string[], timeout = 5000): Promise<{ ok: boolean; out: string }> {
  const { promise, resolve } = Promise.withResolvers<{ ok: boolean; out: string }>();
  execFile(file, args, { timeout, windowsHide: true }, (err, stdout, stderr) =>
    resolve({ ok: !err, out: String(stdout || "") + String(stderr || "") })
  );
  return promise;
}

// Bun's default install locations, independent of PATH. The extension host
// keeps the PATH from its own startup, so a freshly installed Bun is invisible
// to `bun --version` until reload — check the binary on disk instead.
function bunBinaryCandidates(): string[] {
  const home = os.homedir();
  return process.platform === "win32"
    ? [path.join(home, ".bun", "bin", "bun.exe")]
    : [path.join(home, ".bun", "bin", "bun"), "/usr/local/bin/bun", "/opt/bun/bin/bun"];
}

async function freshInstallPresent(): Promise<{ path: string; version: string } | null> {
  for (const f of bunBinaryCandidates()) {
    if (!fs.existsSync(f)) continue;
    const r = await shFile(f, ["--version"]);
    if (r.ok && /^\d/.test(r.out.trim())) return { path: f, version: r.out.trim() };
  }
  return null;
}

interface BunInfo {
  installed: boolean;
  version: string | null;
  path: string | null;
}

async function detectBun(): Promise<BunInfo> {
  const r = await sh("bun", ["--version"]);
  if (r.ok && /^\d/.test(r.out)) {
    const w = await sh("where", ["bun"], 3000);
    const p = process.platform === "win32" ? String(w.out || "").split(/\r?\n/)[0] : "";
    return { installed: true, version: r.out, path: p || "bun" };
  }
  // PATH may be stale in the extension host — fall back to disk locations.
  const fresh = await freshInstallPresent();
  if (fresh) return { installed: true, version: fresh.version, path: fresh.path };
  return { installed: false, version: null, path: null };
}

interface BunProcess {
  pid: number;
  name: string;
  time?: string;
}

function listBunProcesses(): Promise<BunProcess[]> {
  const { promise, resolve } = Promise.withResolvers<BunProcess[]>();
  if (process.platform === "win32") {
    execFile(
      "tasklist",
      ["/FI", "IMAGENAME eq bun.exe", "/FO", "CSV", "/NH"],
      { timeout: 5000, windowsHide: true },
      (err, stdout) => {
        if (err) return resolve([]);
        const out: BunProcess[] = [];
        for (const line of String(stdout || "").split(/\r?\n/)) {
          const m = line.match(/^"([^"]*)","(\d+)"/);
          if (m && /^bun/i.test(m[1])) out.push({ pid: Number(m[2]), name: m[1] });
        }
        resolve(out);
      }
    );
  } else {
    execFile("ps", ["-eo", "pid=,etime=,comm="], { timeout: 5000 }, (err, stdout) => {
      if (err) return resolve([]);
      const out: BunProcess[] = [];
      for (const line of String(stdout || "").split("\n")) {
        const m = line.trim().match(/^(\d+)\s+(\S+)\s+(.*\bbun.*)$/);
        if (m) out.push({ pid: Number(m[1]), name: path.basename(m[3]), time: m[2] });
      }
      resolve(out);
    });
  }
  return promise;
}

function killBunProcess(pid: number, refresh: () => void): void {
  const cmd = process.platform === "win32" ? "taskkill" : "kill";
  const args = process.platform === "win32" ? ["/PID", String(pid), "/F"] : ["-9", String(pid)];
  execFile(cmd, args, { timeout: 5000, windowsHide: true }, (err) => {
    if (err) {
      void vscode.window.showErrorMessage(
        vscode.l10n.t("Failed to kill pid {0}: {1}", pid, err.message)
      );
    }
    refresh();
  });
}

// ---------------------------------------------------------------------------
// Monitor tree view
// ---------------------------------------------------------------------------

class Node {
  constructor(
    public type: "status" | "info" | "process",
    public label: string,
    public desc: string | null,
    public pid?: number
  ) {}
  get contextValue(): string | undefined {
    return this.type === "process" ? "bunProcess" : undefined;
  }
}

class BunMonitorProvider implements vscode.TreeDataProvider<Node> {
  bun: BunInfo = { installed: false, version: null, path: null };
  procs: BunProcess[] = [];

  private readonly _emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this._emitter.event;

  async refreshData(): Promise<void> {
    this.bun = await detectBun();
    this.procs = await listBunProcesses();
  }

  fire(): void {
    this._emitter.fire();
  }

  getTreeItem(node: Node): vscode.TreeItem {
    if (node.type === "status") {
      const item = new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.None);
      item.description = node.desc ?? undefined;
      item.iconPath = node.desc
        ? new vscode.ThemeIcon("check", new vscode.ThemeColor("testing.iconPassed"))
        : new vscode.ThemeIcon("error", new vscode.ThemeColor("testing.iconFailed"));
      item.tooltip = node.desc || vscode.l10n.t("Bun was not found on PATH");
      return item;
    }
    if (node.type === "info") {
      const item = new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.None);
      item.description = node.desc ?? undefined;
      return item;
    }
    const item = new vscode.TreeItem(`pid ${node.pid}`, vscode.TreeItemCollapsibleState.None);
    item.description = node.label;
    item.iconPath = new vscode.ThemeIcon("terminal-bash");
    item.contextValue = "bunProcess";
    return item;
  }

  async getChildren(): Promise<Node[]> {
    await this.refreshData();
    const b = this.bun;
    const nodes: Node[] = [];
    if (!b.installed) {
      // Empty tree -> viewsWelcome content (Install Bun button) is shown.
      return nodes;
    }
    nodes.push(new Node("status", `Bun ${b.version}`, b.path));
    nodes.push(new Node("info", vscode.l10n.t("Processes"), vscode.l10n.t("{0} running", this.procs.length)));
    for (const p of this.procs) {
      nodes.push(new Node("process", p.name + (p.time ? ` (${p.time})` : ""), null, p.pid));
    }
    return nodes;
  }
}

// ---------------------------------------------------------------------------
// Status bar
// ---------------------------------------------------------------------------

function updateStatusBar(item: vscode.StatusBarItem, provider: BunMonitorProvider): void {
  const b = provider.bun;
  if (b.installed) {
    item.text = `$(check) Bun ${b.version}`;
    item.tooltip = vscode.l10n.t("Bun installed at {0} — click to open the Bun Monitor", b.path ?? "");
    item.backgroundColor = undefined;
    item.command = "bunExecutor.refreshPanel";
  } else {
    item.text = `$(cloud-download) ${vscode.l10n.t("Install Bun")}`;
    item.tooltip = vscode.l10n.t("Bun was not found — click to install Bun");
    item.backgroundColor = undefined;
    item.command = "bunExecutor.installBun";
  }
  item.show();
}

// ---------------------------------------------------------------------------
// Installer with terminal watching + modal reload prompt
// ---------------------------------------------------------------------------

function bunInstallCommand(): string {
  return process.platform === "win32"
    ? 'powershell -c "irm bun.sh/install.ps1|iex"'
    : "curl -fsSL https://bun.sh/install | bash";
}

function promptModalReload(version: string): void {
  const reload = vscode.l10n.t("Reload Window");
  void vscode.window
    .showInformationMessage(
      version
        ? vscode.l10n.t(
            "Bun {0} was installed successfully. Reload VS Code so Bun appears on PATH.",
            version
          )
        : vscode.l10n.t("Bun was installed successfully. Reload VS Code so Bun appears on PATH."),
      { modal: true },
      reload
    )
    .then((pick) => {
      if (pick === reload) {
        void vscode.commands.executeCommand("workbench.action.reloadWindow");
      }
    });
}

async function ensureBun(refresh: () => void): Promise<void> {
  const info = await detectBun();
  if (info.installed) {
    void vscode.window.showInformationMessage(
      vscode.l10n.t("Bun {0} is already installed.", info.version ?? "")
    );
    return;
  }

  const term = vscode.window.createTerminal({ name: "Bun install" });
  term.show();
  term.sendText(bunInstallCommand(), true);

  let done = false;
  const promptReload = async () => {
    if (done) return;
    done = true;
    const fresh = await freshInstallPresent();
    promptModalReload(fresh ? fresh.version : "");
    refresh();
  };

  // Watch the installer terminal output for the success marker.
  // onDidWriteTerminalData is proposed API in some versions — guard access.
  const w = vscode.window as typeof vscode.window & {
    onDidWriteTerminalData?: (
      listener: (e: { terminal: vscode.Terminal; data: string }) => void
    ) => vscode.Disposable;
  };
  if (w.onDidWriteTerminalData) {
    w.onDidWriteTerminalData((e) => {
      if (e.terminal !== term) return;
      if (/was installed successfully/i.test(e.data)) void promptReload();
    });
  }

  // Fallback: poll for the binary on disk (PATH-independent), 5 min cap.
  const started = Date.now();
  const timer = setInterval(async () => {
    if (done) {
      clearInterval(timer);
      return;
    }
    const fresh = await freshInstallPresent();
    if (fresh) {
      clearInterval(timer);
      void promptReload();
    } else if (Date.now() - started > 5 * 60 * 1000) {
      clearInterval(timer);
    }
  }, 5000);
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

export function registerMonitor(context: vscode.ExtensionContext): void {
  const provider = new BunMonitorProvider();
  const refresh = () => {
    void provider.refreshData().then(() => {
      provider.fire();
      updateStatusBar(statusItem, provider);
    });
  };

  const tree = vscode.window.createTreeView("bunExecutor.monitor", {
    treeDataProvider: provider,
    showCollapseAll: false,
  });

  const statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);

  context.subscriptions.push(
    tree,
    statusItem,
    vscode.commands.registerCommand("bunExecutor.installBun", () => ensureBun(refresh)),
    vscode.commands.registerCommand("bunExecutor.checkBun", async () => {
      const info = await detectBun();
      if (info.installed) {
        void vscode.window.showInformationMessage(
          vscode.l10n.t("Bun {0} found on PATH.", info.version ?? "")
        );
      } else {
        void vscode.window.showWarningMessage(vscode.l10n.t("Bun was not found on PATH"));
      }
      refresh();
    }),
    vscode.commands.registerCommand("bunExecutor.refreshPanel", refresh),
    vscode.commands.registerCommand("bunExecutor.openDocs", () =>
      vscode.env.openExternal(vscode.Uri.parse(DOCS_URL))
    ),
    vscode.commands.registerCommand("bunExecutor.killProcess", (node: Node) => {
      if (node && node.type === "process" && node.pid) killBunProcess(node.pid, refresh);
    })
  );

  const refreshTimer = setInterval(refresh, REFRESH_MS);
  context.subscriptions.push({ dispose: () => clearInterval(refreshTimer) });

  // First paint.
  refresh();

  // On startup: if Bun is not installed, notify the user with an install offer.
  void provider.refreshData().then(async () => {
    updateStatusBar(statusItem, provider);
    if (!provider.bun.installed) {
      const install = vscode.l10n.t("Install Bun");
      const docs = vscode.l10n.t("Docs");
      const choice = await vscode.window.showWarningMessage(
        vscode.l10n.t(
          '"Bun" was not found on this system. Some features require Bun to execute code. Install it now?'
        ),
        install,
        docs
      );
      if (choice === install) {
        await ensureBun(refresh);
      } else if (choice === docs) {
        await vscode.env.openExternal(vscode.Uri.parse(DOCS_URL));
      }
    }
  });
}