#!/usr/bin/env node

// src/cli.ts
var VERSION = "0.1.0";
var args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log(VERSION);
} else {
  console.error("usage: article-engine --version");
  process.exitCode = 1;
}
