import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { seedTerms, collectProjectPaths, remoteUrlsFor } from "../src/seed.js";

const base = { remoteUrls: [], hostname: "", username: "" };

describe("seedTerms", () => {
  it("splits a windows path into segments and dotted parts", () => {
    const t = seedTerms({ ...base, projectPaths: ["C:\\dev\\PEMS\\PEMS.AutoIssueService\\src"] });
    expect(t).toContain("PEMS");
    expect(t).toContain("AutoIssueService");
    expect(t).toContain("PEMS.AutoIssueService");
    expect(t).not.toContain("src");
    expect(t).not.toContain("dev");
  });
  it("handles posix separators", () => {
    const t = seedTerms({ ...base, projectPaths: ["/home/u/Acme/widget-core"] });
    expect(t).toContain("widget-core");
    expect(t).toContain("Acme");
  });
  it("keeps hyphenated names whole", () => {
    const t = seedTerms({ ...base, projectPaths: ["C:\\dev\\budget-tracker-ai"] });
    expect(t).toContain("budget-tracker-ai");
    expect(t).not.toContain("budget");
  });
  it("extracts org and repo from ssh and https remotes", () => {
    const t = seedTerms({
      ...base,
      remoteUrls: ["git@github.com:RyzenicLabsDev/lts-demo.git", "https://github.com/Acme/Thing.git"],
      projectPaths: [],
    });
    expect(t).toEqual(expect.arrayContaining(["RyzenicLabsDev", "lts-demo", "Acme", "Thing"]));
    expect(t).not.toContain("lts-demo.git");
  });
  it("keeps all path parts of azure devops remotes", () => {
    for (const u of ["https://dev.azure.com/AcmeOrg/Payments/_git/Gateway.Api", "https://user@dev.azure.com/AcmeOrg/Payments/_git/Gateway.Api"]) {
      const t = seedTerms({ ...base, remoteUrls: [u], projectPaths: [] });
      expect(t).toEqual(expect.arrayContaining(["AcmeOrg", "Payments", "Gateway.Api", "Gateway"]));
      expect(t).not.toContain("_git");
    }
  });
  it("keeps gitlab subgroups", () => {
    const t = seedTerms({ ...base, remoteUrls: ["git@gitlab.com:group/sub/repo.git"], projectPaths: [] });
    expect(t).toEqual(expect.arrayContaining(["group", "sub", "repo"]));
  });
  it("handles scp-form remotes without a user", () => {
    const t = seedTerms({ ...base, remoteUrls: ["myhost:orgname/reponame.git"], projectPaths: [] });
    expect(t).toEqual(expect.arrayContaining(["orgname", "reponame"]));
    expect(t).not.toContain("myhost:orgname");
  });
  it("includes hostname and username, drops short and stoplisted (case-insensitive)", () => {
    const t = seedTerms({ ...base, projectPaths: ["C:\\Users\\SRC\\ab"], hostname: "DESKTOP-XYZ", username: "bob" });
    expect(t).toContain("DESKTOP-XYZ");
    expect(t).toContain("bob");
    expect(t).not.toContain("SRC");
    expect(t).not.toContain("ab");
  });
  it("dedupes case-insensitively", () => {
    const t = seedTerms({ ...base, projectPaths: ["C:\\a\\Foo\\foo"], username: "FOO" });
    expect(t.filter((x) => x.toLowerCase() === "foo")).toHaveLength(1);
  });
});

describe("collectProjectPaths", () => {
  it("reads history project fields and transcript cwd fields, skipping junk", async () => {
    const home = mkdtempSync(join(tmpdir(), "ch-"));
    writeFileSync(
      join(home, "history.jsonl"),
      [
        JSON.stringify({ display: "x", project: "C:\\dev\\one", sessionId: "s" }),
        "not json",
        JSON.stringify({ display: "y", project: "C:\\dev\\one" }),
        JSON.stringify({ display: "z", project: "C:\\dev\\two" }),
      ].join("\n"),
    );
    mkdirSync(join(home, "projects", "p1"), { recursive: true });
    writeFileSync(
      join(home, "projects", "p1", "a.jsonl"),
      ["{bad", JSON.stringify({ type: "user", cwd: "C:\\dev\\three" }), JSON.stringify({ type: "assistant", cwd: "C:\\dev\\one" })].join("\n"),
    );
    const got = (await collectProjectPaths(home)).sort();
    expect(got).toEqual(["C:\\dev\\one", "C:\\dev\\three", "C:\\dev\\two"]);
  });
  it("returns [] for a missing home", async () => {
    expect(await collectProjectPaths(join(tmpdir(), "does-not-exist-xyz"))).toEqual([]);
  });
});

describe("remoteUrlsFor", () => {
  it("lists unique fetch urls, ignoring failures", () => {
    const d = mkdtempSync(join(tmpdir(), "repo-"));
    execFileSync("git", ["-C", d, "init", "-q"]);
    execFileSync("git", ["-C", d, "remote", "add", "origin", "git@github.com:Acme/demo.git"]);
    const urls = remoteUrlsFor([d, join(d, "nope"), tmpdir() + "/definitely-missing-dir"]);
    expect(urls).toEqual(["git@github.com:Acme/demo.git"]);
  });
});
