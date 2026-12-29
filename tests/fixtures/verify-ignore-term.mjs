process.stdout.write("verify-ignore-term\n");
process.on("SIGTERM", () => {});
setInterval(() => {}, 1_000);
