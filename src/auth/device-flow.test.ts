import { describe, it, expect, vi } from "vitest";
import { DeviceFlow } from "./device-flow.js";
import { fakeDeviceAuth } from "./test-helpers.js";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("DeviceFlow", () => {
  it("returns the code promptly instead of waiting for the user", async () => {
    const fake = fakeDeviceAuth();
    const now = 1_000_000;
    const flow = new DeviceFlow({ clientId: "cid", createAuth: fake.createAuth, now: () => now });

    const started = Date.now();
    const first = await flow.poll();
    expect(Date.now() - started).toBeLessThan(1000);
    expect(first).toEqual({
      status: "pending",
      userCode: "CODE-0001",
      verificationUri: "https://github.com/login/device",
      expiresAt: new Date(now + 900_000),
      replacedExpired: false,
    });

    // The user still has not authorized: the next call must not block on the poll either.
    const second = await flow.poll();
    expect(second).toMatchObject({ status: "pending", userCode: "CODE-0001" });
    expect(fake.createAuth).toHaveBeenCalledOnce();
  });

  it("requests the project scopes for an OAuth App", async () => {
    const fake = fakeDeviceAuth();
    await new DeviceFlow({ clientId: "cid", createAuth: fake.createAuth }).poll();
    expect(fake.createAuth.mock.calls[0][0]).toMatchObject({
      clientType: "oauth-app",
      clientId: "cid",
      scopes: ["read:project", "project", "repo"],
    });
  });

  it("returns the token once the user has authorized, and reports it to onToken", async () => {
    const fake = fakeDeviceAuth();
    const onToken = vi.fn();
    const flow = new DeviceFlow({ clientId: "cid", createAuth: fake.createAuth, onToken });
    await flow.poll();
    fake.flows[0].authorize("gho_device");
    await tick();
    expect(onToken).toHaveBeenCalledWith("gho_device");
    expect(await flow.poll()).toEqual({ status: "authorized", token: "gho_device" });
  });

  it("does not cache an expired code: the next call issues a new one", async () => {
    const fake = fakeDeviceAuth();
    const flow = new DeviceFlow({ clientId: "cid", createAuth: fake.createAuth });
    await flow.poll();

    // GitHub tells the background poll the code expired.
    fake.flows[0].fail(new Error("expired_token"));
    await tick();

    const next = await flow.poll();
    expect(next).toMatchObject({
      status: "pending",
      userCode: "CODE-0002",
      replacedExpired: true,
    });
    expect(fake.createAuth).toHaveBeenCalledTimes(2);
  });

  it("issues a new code when the clock passes expiry before the poll notices", async () => {
    const fake = fakeDeviceAuth();
    let now = 0;
    const flow = new DeviceFlow({ clientId: "cid", createAuth: fake.createAuth, now: () => now });
    await flow.poll();
    now = 900_001;
    expect(await flow.poll()).toMatchObject({ status: "pending", userCode: "CODE-0002" });

    // A late answer for the abandoned code must not be handed out as the result of the new one.
    fake.flows[0].fail(new Error("expired_token"));
    await tick();
    expect(await flow.poll()).toMatchObject({ status: "pending", userCode: "CODE-0002" });
  });

  it("never leaves the background poll as an unhandled rejection", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const fake = fakeDeviceAuth();
      const flow = new DeviceFlow({ clientId: "cid", createAuth: fake.createAuth });
      await flow.poll();
      fake.flows[0].fail(new Error("expired_token"));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("surfaces a failure to start, and starts cleanly on the next call", async () => {
    const fake = fakeDeviceAuth();
    const flow = new DeviceFlow({ clientId: "cid", createAuth: fake.createAuth });
    fake.failNextStart(new Error("Not Found"));
    await expect(flow.poll()).rejects.toThrow("Not Found");
    fake.clearStartFailure();
    expect(await flow.poll()).toMatchObject({ status: "pending", userCode: "CODE-0001" });
  });

  it("gives up waiting for a device code after the start timeout", async () => {
    const fake = fakeDeviceAuth();
    fake.hangStart();
    const flow = new DeviceFlow({ clientId: "cid", createAuth: fake.createAuth, startTimeoutMs: 20 });
    await expect(flow.poll()).rejects.toThrow(/timed out/);
  });
});
