import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { seedTerms, collectProjectPaths, collectSeedPaths, remoteUrlsFor } from "../src/seed.js";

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
  it.each([
    ["https://contoso.visualstudio.com/DefaultCollection/_git/Repo", ["contoso"]],
    ["git@gitlab.contoso.com:team/repo.git", ["contoso"]],
    ["ssh://git@bitbucket.contoso.internal:7999/proj/repo.git", ["contoso", "internal"]],
    ["https://user@fabrikam.ghe.io/org/repo", ["fabrikam", "ghe"]],
    ["git@ssh.dev.azure.com:v3/Org/Proj/Repo", []],
    ["git@github.com:Org/Repo.git", []],
    ["https://git-codecommit.us-east-1.amazonaws.com/v1/repos/x", []],
  ])("seeds non-public host labels of %s", (url, want) => {
    const t = seedTerms({ ...base, remoteUrls: [url], projectPaths: [] }).map((x) => x.toLowerCase());
    for (const w of want) expect(t).toContain(w);
    for (const pub of ["github", "gitlab", "bitbucket", "com", "visualstudio", "azure", "ssh", "dev", "io", "amazonaws", "git"]) {
      expect(t).not.toContain(pub);
    }
  });
  it("seeds labels of ssh://host:port remotes without the port and drops numeric labels", () => {
    const t = seedTerms({ ...base, remoteUrls: ["ssh://git@10.20.30.400:22/x/y.git", "ssh://tailwind-host:2222/x/y"], projectPaths: [] });
    expect(t).toContain("tailwind-host");
    expect(t).not.toContain("400");
    expect(t.some((x) => x.includes(":"))).toBe(false);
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

describe("seedTerms filePaths (namespace roots)", () => {
  const seed = (...filePaths: string[]) => seedTerms({ ...base, projectPaths: [], filePaths });
  it("seeds the root and root.second of a dotted directory segment", () => {
    const t = seed("PEMS.AutoIssueService.Shared/Foo.cs");
    expect(t).toEqual(["PEMS", "PEMS.AutoIssueService"]);
  });
  it("seeds dotted basenames, ignoring the final extension", () => {
    expect(seed("C:\\work\\Contoso.Billing.csproj")).toEqual(["Contoso", "Contoso.Billing"]);
    expect(seed("/w/Fabrikam.Core.Api.sln")).toEqual(["Fabrikam", "Fabrikam.Core"]);
  });
  it("does not seed plain directory names, single-part basenames or extensions", () => {
    expect(seed("C:\\work\\Northwind\\src\\Program.cs", "/home/u/Tailspin/readme.md", "Contoso.sln")).toEqual([]);
  });
  it("skips a first part under 3 chars or in the stoplist but keeps the pair", () => {
    expect(seed("Ab.Core/x.cs")).toEqual(["Ab.Core"]);
    expect(seed("src.Widgets/x.cs")).toEqual(["src.Widgets"]);
  });
  it("ignores tooling file names, dotfiles and vendored dependency paths", () => {
    expect(
      seed(
        "/p/vite.config.ts", "/p/app.test.ts", "/p/jquery.min.js", "/p/docker-compose.override.yml",
        "/p/.github/workflows/ci.yml", "/p/.eslintrc.json",
        "/p/node_modules/lodash.merge/index.js", "C:\\Users\\u\\.nuget\\packages\\Newtonsoft.Json\\13.0.1\\x.dll",
        "/p/System.Text.Json/x.cs", "/p/Microsoft.Extensions.Hosting/x.cs",
      ),
    ).toEqual([]);
  });
  it("keeps own code under packages/, bin/, obj/ and test project dirs", () => {
    expect(seed("/m/packages/Initech.Core/index.ts")).toEqual(["Initech", "Initech.Core"]);
    expect(seed("/p/obj/Debug/Umbrella.Api.AssemblyInfo.cs")).toEqual(["Umbrella", "Umbrella.Api"]);
    expect(seed("/s/Hooli.Billing.Tests/BillingTests.cs")).toEqual(["Hooli", "Hooli.Billing"]);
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
  it("collectSeedPaths also collects tool_use file paths from the first 2,000 transcript lines", async () => {
    const home = mkdtempSync(join(tmpdir(), "ch-"));
    mkdirSync(join(home, "projects", "p1"), { recursive: true });
    const tool = (input: object) => JSON.stringify({ type: "assistant", cwd: "C:\\dev\\x", message: { content: [{ type: "text", text: "hi" }, { type: "tool_use", name: "Read", input }] } });
    const filler = Array.from({ length: 1995 }, () => JSON.stringify({ type: "user", message: { content: "x" } }));
    writeFileSync(
      join(home, "projects", "p1", "a.jsonl"),
      [
        tool({ file_path: "C:\\dev\\A.One\\f.cs" }),
        tool({ path: "/w/B.Two" }),
        tool({ notebook_path: "/w/n.ipynb" }),
        tool({ command: "ls", file_path: 7 }),
        "{bad",
        ...filler,
        tool({ file_path: "/late/Never.Seen/x.cs" }),
      ].join("\n"),
    );
    const got = await collectSeedPaths(home);
    expect(got.projectPaths).toEqual(["C:\\dev\\x"]);
    expect(got.filePaths.sort()).toEqual(["/w/B.Two", "/w/n.ipynb", "C:\\dev\\A.One\\f.cs"]);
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
