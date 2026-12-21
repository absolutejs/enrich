import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { createServer, type Server, type Socket } from "node:net";

type Answer = unknown[] | { code: string };
const dns: Record<string, Record<string, Answer>> = {
  resolve4: {},
  resolve6: {},
  resolveMx: {},
};
const answer = (kind: string) => async (domain: string) => {
  const value = dns[kind]?.[domain] ?? { code: "ENODATA" };
  if (Array.isArray(value)) return value;
  throw Object.assign(new Error(`${kind} ${value.code}`), value);
};
mock.module("node:dns/promises", () => ({
  resolve4: answer("resolve4"),
  resolve6: answer("resolve6"),
  resolveMx: answer("resolveMx"),
  resolveTxt: async () => [],
}));

const { mxHostsFor } = await import("./dns");
const { verifyEmail } = await import("./verify");
const { findEmail } = await import("./findEmail");
const { clearEnrichHealthLog, createEnrichHealthChecks } =
  await import("./health");
type CheckName = "enrich_dns" | "enrich_smtp" | "enrich_verifier";

const run = async (name: CheckName) => {
  const check = createEnrichHealthChecks({ graceMs: 0 }).find(
    (entry) => entry.name === name,
  );
  if (!check) throw new Error(`no check ${name}`);
  return check.check();
};

/* A mail server that answers RCPT for the real address with `rcpt`, the
 * random catch-all probe with 550, and MAIL FROM with `mailFrom`. */
const servers: Server[] = [];
const smtpServer = (rcpt: number, mailFrom = 250) =>
  new Promise<number>((resolve) => {
    const server = createServer((socket: Socket) => {
      socket.write("220 mx.test ESMTP\r\n");
      let rcpts = 0;
      socket.on("data", (chunk) => {
        for (const line of String(chunk).split("\r\n").filter(Boolean)) {
          if (line.startsWith("EHLO")) socket.write("250 mx.test\r\n");
          else if (line.startsWith("MAIL"))
            socket.write(`${mailFrom} sender\r\n`);
          else if (line.startsWith("RCPT")) {
            rcpts += 1;
            socket.write(
              rcpts === 1 ? "550 no such user\r\n" : `${rcpt} rcpt\r\n`,
            );
          } else if (line.startsWith("QUIT")) socket.end("221 bye\r\n");
        }
      });
    });
    servers.push(server);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve(typeof address === "object" && address ? address.port : 0);
    });
  });
afterAll(() => {
  for (const server of servers) server.close();
});

beforeEach(() => {
  clearEnrichHealthLog();
  for (const table of Object.values(dns))
    for (const key of Object.keys(table)) delete table[key];
});

describe("enrich health and lookups", () => {
  test("names its checks", () => {
    expect(createEnrichHealthChecks().map((check) => check.name)).toEqual([
      "enrich_dns",
      "enrich_smtp",
      "enrich_verifier",
    ]);
  });

  test("a domain with no MX but an address takes mail there; a missing one doesn't", async () => {
    dns.resolve4["implicit.test"] = ["192.0.2.1"];
    expect(await mxHostsFor("implicit.test")).toEqual(["implicit.test"]);
    dns.resolveMx["gone.test"] = { code: "ENOTFOUND" };
    expect(await mxHostsFor("gone.test")).toEqual([]);
    expect((await run("enrich_dns")).status).toBe("pass");
  });

  test("DNS that can't answer is unknown, never undeliverable", async () => {
    dns.resolveMx["acme.test"] = { code: "ESERVFAIL" };
    for (let index = 0; index < 3; index += 1)
      expect(await verifyEmail("jane@acme.test")).toMatchObject({
        reason: "dns lookup failed",
        status: "unknown",
      });
    expect((await run("enrich_dns")).status).toBe("fail");
    await expect(
      findEmail({ domain: "acme.test", fullName: "Jane Doe" }),
    ).rejects.toThrow("DNS lookup for acme.test failed");
  });

  test("a greylisting 4xx is deferred, not rejected", async () => {
    const port = await smtpServer(450);
    dns.resolveMx["acme.test"] = [{ exchange: "127.0.0.1", priority: 10 }];
    expect(await verifyEmail("jane@acme.test", { port })).toMatchObject({
      reason: "smtp deferred (450)",
      status: "unknown",
    });
    expect((await run("enrich_smtp")).status).toBe("pass");
  });

  test("unreachable mail servers and a refused sender fail SMTP", async () => {
    dns.resolveMx["acme.test"] = [{ exchange: "127.0.0.1", priority: 10 }];
    const closed = createServer();
    const port = await new Promise<number>((resolve) =>
      closed.listen(0, "127.0.0.1", () => {
        const address = closed.address();
        resolve(typeof address === "object" && address ? address.port : 0);
      }),
    );
    await new Promise((resolve) => closed.close(resolve));
    for (let index = 0; index < 3; index += 1)
      await verifyEmail("jane@acme.test", { port });
    expect(await run("enrich_smtp")).toMatchObject({ status: "fail" });

    clearEnrichHealthLog();
    const refusing = await smtpServer(250, 554);
    for (let index = 0; index < 3; index += 1)
      await verifyEmail("jane@acme.test", { port: refusing });
    expect((await run("enrich_smtp")).status).toBe("fail");
  });

  test("a throwing verifier fails its check", async () => {
    dns.resolveMx["acme.test"] = [{ exchange: "mx.acme.test", priority: 10 }];
    const verifier = async () => {
      throw new Error("verifier API: 503");
    };
    for (let index = 0; index < 3; index += 1)
      await findEmail(
        { domain: "acme.test", fullName: "Jane Doe" },
        { verifier },
      ).catch(() => undefined);
    expect((await run("enrich_verifier")).status).toBe("fail");
  });
});
