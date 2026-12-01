import { defineProject } from "vitest/config";

// The CLI's tests each start a server on a fast fake clock. They run after the other projects (a later group), so
// their load never meets the server's timing-sensitive tests, such as the event-loop lag check of
// packages/server/test/serial/throughput.test.ts.
export default defineProject({
  test: {
    name: "@kolektiv/boardyard",
    sequence: { groupOrder: 1 },
  },
});
