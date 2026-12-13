const VERSION = "0.1.0";

const args = process.argv.slice(2);

if (args.includes("--version")) {
  console.log(VERSION);
} else {
  console.error("usage: article-engine --version");
  process.exitCode = 1;
}
