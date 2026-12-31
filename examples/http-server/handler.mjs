export default function (input) {
  if (input.failOnPath !== "" && input.url === input.failOnPath) {
    throw new Error("handler failed");
  }

  return {
    method: input.method,
    url: input.url,
    body: input.body,
  };
}
