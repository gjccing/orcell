const chunk = "x".repeat(64 * 1024);
for (let index = 0; index < 20; index += 1) {
  process.stdout.write(chunk);
}
