// check_setup: tells a new user what is and isn't ready, with the fix for each problem.
import type { Vault } from "./vault.js";

type Status = "ok" | "warn" | "fail" | "info";
interface Check {
  check: string;
  status: Status;
  detail: string;
  fix?: string;
}

/** Recommended Obsidian Git settings, as stored in .obsidian/plugins/obsidian-git/data.json. */
interface GitPluginSettings {
  autoSaveInterval?: number;
  autoPullInterval?: number;
  autoPushInterval?: number;
  autoPullOnBoot?: boolean;
  pullBeforePush?: boolean;
  disablePush?: boolean;
  syncMethod?: string;
  differentIntervalCommitAndPush?: boolean;
}

export async function checkSetup(vault: Vault): Promise<{ ready: boolean; summary: string; checks: Check[] }> {
  const checks: Check[] = [];
  const add = (c: Check) => checks.push(c);
  const done = () => {
    const fails = checks.filter((c) => c.status === "fail").length;
    const warns = checks.filter((c) => c.status === "warn").length;
    return {
      ready: fails === 0,
      summary: fails ? `${fails} problem(s) to fix before the vault tools can work.` : warns ? `Working. ${warns} suggestion(s) below.` : "Everything looks good.",
      checks,
    };
  };

  // 1. Token and repository.
  let repo: { private: boolean; default_branch: string; html_url: string };
  try {
    repo = await vault.gh.repoInfo();
  } catch (e) {
    add({
      check: "GitHub access",
      status: "fail",
      detail: e instanceof Error ? e.message : String(e),
      fix: "Check GITHUB_REPO (owner/repo) and that GITHUB_TOKEN is a fine-grained token with access to that repository and Contents permission.",
    });
    return done();
  }
  add({ check: "GitHub access", status: "ok", detail: `The token can read ${vault.gh.owner}/${vault.gh.repo}.` });
  add(
    repo.private
      ? { check: "Repository is private", status: "ok", detail: "Only you (and people you invite) can see the vault." }
      : {
          check: "Repository is private",
          status: "warn",
          detail: "The vault repository is public: anyone can read your notes on GitHub.",
          fix: "On GitHub: repository Settings > General > Danger Zone > Change visibility > Private.",
        },
  );

  // 2. Branch and the vault itself.
  let snap;
  try {
    snap = await vault.snapshot();
  } catch (e) {
    add({
      check: "Branch",
      status: "fail",
      detail: e instanceof Error ? e.message : String(e),
      fix: "The repository may be empty: let Obsidian Git make its first commit and push, or set GITHUB_BRANCH.",
    });
    return done();
  }
  add({ check: "Branch", status: "ok", detail: `Using branch "${await vault.gh.branch()}" at commit ${snap.commit.slice(0, 7)}.` });

  const root = vault.vaultFolder;
  const hasObsidian = snap.vaultRoots.includes(root);
  if (!hasObsidian) {
    const others = snap.vaultRoots.filter((r) => r !== root);
    add({
      check: "Vault folder",
      status: others.length ? "fail" : snap.notes.size ? "warn" : "fail",
      detail: others.length
        ? `No .obsidian folder at ${root ? `"${root}"` : "the repository root"}, but there is one in: ${others.map((r) => `"${r || "(root)"}"`).join(", ")}.`
        : `No .obsidian folder found${snap.notes.size ? `, though there are ${snap.notes.size} Markdown files` : " and no notes"}.`,
      fix: others.length
        ? `Set VAULT_PATH to "${others[0]}".`
        : "Push the whole vault folder (including .obsidian) with Obsidian Git. Without .obsidian the notes still work, but daily-note settings and plugin checks don't.",
    });
  } else {
    add({ check: "Vault folder", status: "ok", detail: `Found the vault${root ? ` in "${root}"` : " at the repository root"} with ${snap.notes.size} notes.` });
  }

  // 3. Is Obsidian Git keeping the repository up to date?
  let plugins: string[] = [];
  try {
    plugins = JSON.parse(snap.config.get(".obsidian/community-plugins.json") ?? "[]");
  } catch {
    /* ignore */
  }
  const gitEnabled = plugins.includes("obsidian-git");
  const rawSettings = snap.config.get(".obsidian/plugins/obsidian-git/data.json");
  if (!gitEnabled) {
    add({
      check: "Obsidian Git plugin",
      status: hasObsidian ? "warn" : "info",
      detail: hasObsidian
        ? "Obsidian Git isn't enabled in this vault, so changes on your devices only reach GitHub when you push them yourself."
        : "Can't tell whether Obsidian Git is installed (no .obsidian folder in the repository).",
      fix: "In Obsidian: Settings > Community plugins > Browse > search \"Git\" (by Vinzent) > Install > Enable. Then set it up as the README's Obsidian Git section describes.",
    });
  } else if (!rawSettings) {
    add({ check: "Obsidian Git plugin", status: "info", detail: "Obsidian Git is enabled; its settings file isn't in the repository, so its timers can't be checked." });
  } else {
    let s: GitPluginSettings = {};
    try {
      s = JSON.parse(rawSettings);
    } catch {
      /* ignore */
    }
    add({ check: "Obsidian Git plugin", status: "ok", detail: "Obsidian Git is enabled." });
    const commitEvery = s.autoSaveInterval ?? 0;
    add(
      commitEvery > 0
        ? { check: "Automatic commit and sync", status: "ok", detail: `Your changes are committed and synced every ${commitEvery} min.` }
        : {
            check: "Automatic commit and sync",
            status: "warn",
            detail: "Automatic commit and sync is off, so notes you write reach GitHub (and Claude) only when you sync by hand.",
            fix: "Obsidian Git settings: \"Auto commit-and-sync interval (minutes)\": 5 to 10.",
          },
    );
    if (commitEvery > 0 && s.differentIntervalCommitAndPush && (s.autoPushInterval ?? 0) === 0) {
      add({
        check: "Automatic push",
        status: "warn",
        detail: "Commits are made automatically but never pushed, so GitHub (and Claude) don't see them.",
        fix: "Obsidian Git settings: set an auto push interval, or turn off separate commit and push timers.",
      });
    }
    const pullEvery = s.autoPullInterval ?? 0;
    add(
      pullEvery > 0 && pullEvery <= 10
        ? { check: "Automatic pull", status: "ok", detail: `Changes made by Claude reach Obsidian within ${pullEvery} min.` }
        : {
            check: "Automatic pull",
            status: "warn",
            detail: pullEvery > 0 ? `Pulls only every ${pullEvery} min, so Claude's edits take a while to show up.` : "Automatic pull is off, so edits made by Claude only show up when you pull by hand.",
            fix: "Obsidian Git settings: \"Auto pull interval (minutes)\": 5.",
          },
    );
    if (s.autoPullOnBoot === false || s.autoPullOnBoot === undefined) {
      add({
        check: "Pull on startup",
        status: "warn",
        detail: "Obsidian doesn't pull when it opens, so you may start editing an old copy of a note Claude changed.",
        fix: "Obsidian Git settings: \"Pull on startup\": on.",
      });
    }
    if (s.pullBeforePush === false) {
      add({ check: "Pull before push", status: "warn", detail: "Obsidian Git pushes without pulling first, which makes rejected pushes likelier.", fix: "Obsidian Git settings: \"Pull before push\": on." });
    }
    if (s.disablePush) {
      add({ check: "Push", status: "warn", detail: "Pushing is disabled in Obsidian Git on the device that last saved its settings.", fix: "Obsidian Git settings: turn off \"Disable push\"." });
    }
  }

  // 4. Files that cause needless conflicts between devices.
  const noisy = snap.hidden.filter((p) => /^\.obsidian\/workspace(-mobile)?\.json$/.test(p));
  if (noisy.length) {
    add({
      check: "Workspace files ignored",
      status: "warn",
      detail: `${noisy.join(" and ")} ${noisy.length > 1 ? "are" : "is"} committed. These change on every click and cause conflicts between devices.`,
      fix: "Add these lines to .gitignore at the vault root, then remove the files from git (Obsidian Git command palette or `git rm --cached`):\n.obsidian/workspace.json\n.obsidian/workspace-mobile.json\n.trash/",
    });
  }

  // 5. Is it being kept up to date at all?
  try {
    const [last] = await vault.gh.recentCommits(1);
    if (last?.date) {
      const days = Math.floor((Date.now() - Date.parse(last.date)) / 86_400_000);
      add({
        check: "Last sync",
        status: days > 30 ? "warn" : "info",
        detail: `The last commit was ${days === 0 ? "today" : `${days} day(s) ago`}: "${last.message.split("\n")[0]!.slice(0, 80)}".`,
        ...(days > 30 ? { fix: "If you've written notes since, open Obsidian and run \"Obsidian Git: Commit-and-sync\"." } : {}),
      });
    }
  } catch {
    /* not essential */
  }

  add(
    vault.readOnly
      ? { check: "Writing", status: "info", detail: "READ_ONLY is on: Claude can read the vault but not change it." }
      : { check: "Writing", status: "info", detail: "Writing is on. The token needs Contents: Read and write; this is confirmed on the first write." },
  );
  return done();
}
