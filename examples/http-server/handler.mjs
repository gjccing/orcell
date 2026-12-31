export default function ({ request, failOnPath }) {
  const { method, url, body } = request;
  if (failOnPath !== "" && url === failOnPath) throw new Error("handler failed");
  return { method, url, body };
}
