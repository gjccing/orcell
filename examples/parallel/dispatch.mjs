import { invoke, unschedule, wait } from "orcell/runtime";

export default async function (input) {
  unschedule("worker");
  const first = invoke("worker", { value: input.left });
  const second = invoke("worker", { value: input.right });
  return {
    left: await wait(first),
    right: await wait(second),
  };
}
