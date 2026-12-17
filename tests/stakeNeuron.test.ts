import { createHash } from "crypto";
import { readFileSync } from "fs";
import { resolve } from "path";

import { LedgerError, ResponseError } from "@zondax/ledger-js";

import InternetComputerApp, { type PolledCall } from "../src";
import { requestId } from "../src/requestHash";

const PATH = "m/44'/223'/0'/0/0";
const SERIALIZED_PATH = "2c000080df000080000000800000000000000000";

/**
 * From the tests of the Ledger app (tests/stake_neuron_gen.py --zemu). `blob` is what the
 * device expects to receive, and `hashes` are the request ids of the approve, its
 * read_state, the create_neuron and its read_state, computed by that script.
 */
const VECTORS: { name: string; blob: string; hashes: string[] }[] = JSON.parse(
  readFileSync(resolve(__dirname, "stake_neuron.json"), "utf8"),
);

function callsOf(blob: string): [PolledCall, PolledCall] {
  const data = Buffer.from(blob, "hex");
  const parts: Buffer[] = [];
  for (let i = 0; i < data.length;) {
    const length = data.readUInt32LE(i);
    parts.push(data.subarray(i + 4, i + 4 + length));
    i += 4 + length;
  }
  expect(parts).toHaveLength(4);
  return [
    { checkStatus: parts[0], request: parts[1] },
    { checkStatus: parts[2], request: parts[3] },
  ];
}

const signed = (id: string) =>
  createHash("sha256")
    .update("\x0Aic-request")
    .update(Buffer.from(id, "hex"))
    .digest();

/** Answers 9000 to every chunk but the last one, which gets `last`. */
function appReplying(last: { data?: Buffer; sw: number }) {
  const sent: { ins: number; p1: number; p2: number; data: Buffer }[] = [];
  const send = async (
    _cla: number,
    ins: number,
    p1: number,
    p2: number,
    data: Buffer = Buffer.alloc(0),
    statusList: number[] = [LedgerError.NoErrors],
  ): Promise<Buffer> => {
    sent.push({ ins, p1, p2, data });
    const reply = p1 === 2 ? last : { sw: 0x9000 };
    if (!statusList.includes(reply.sw)) {
      throw Object.assign(new Error("status"), { statusCode: reply.sw });
    }
    const sw = Buffer.alloc(2);
    sw.writeUInt16BE(reply.sw);
    return Buffer.concat([reply.data ?? Buffer.alloc(0), sw]);
  };
  return { app: new InternetComputerApp({ send }), sent };
}

const signatures = [1, 2, 3, 4].map((i) => Buffer.alloc(64, i));
const [approve, createNeuron] = callsOf(VECTORS[0].blob);

describe("requestId", () => {
  // The example of the IC interface specification
  it("matches the specification", () => {
    const text = (s: string) =>
      Buffer.concat([Buffer.from([0x60 + s.length]), Buffer.from(s)]);
    const blob = (b: number[]) => Buffer.from([0x40 + b.length, ...b]);
    const expiry = Buffer.alloc(9, 0x1b);
    expiry.writeBigUInt64BE(1685570400000000000n, 1);
    const envelope = Buffer.concat([
      Buffer.from("d9d9f7a1", "hex"),
      text("content"),
      Buffer.from([0xa6]),
      ...[text("request_type"), text("call")],
      ...[text("canister_id"), blob([0, 0, 0, 0, 0, 0, 0x04, 0xd2])],
      ...[text("method_name"), text("hello")],
      ...[text("arg"), blob([0x44, 0x49, 0x44, 0x4c, 0x00, 0xfd, 0x2a])],
      ...[text("ingress_expiry"), expiry],
      ...[text("sender"), blob([0x04])],
    ]);
    expect(requestId(envelope).toString("hex")).toBe(
      "1d1091364d6bb8a6c16b203ee75467d59ead468f523eb058880ae8ec80e2b101",
    );
  });

  it.each([
    ["empty", ""],
    ["cut short", approve.request.subarray(0, -1).toString("hex")],
    ["a trailing byte", `${approve.request.toString("hex")}00`],
    ["no content", "a0"],
    ["a content that is not a map", "a167636f6e74656e7401"],
    ["a map in the content", "a167636f6e74656e74a16161a0"],
    ["a repeated key", "a167636f6e74656e74a2616101616102"],
    ["an indefinite length", "bf67636f6e74656e74a0ff"],
    ["a negative integer", "a167636f6e74656e74a1616120"],
    ["a huge length", "5bffffffffffffffff"],
  ])("refuses %s", (_name, hex) => {
    expect(() => requestId(Buffer.from(hex, "hex"))).toThrow(ResponseError);
  });
});

describe("signStakeNeuron", () => {
  it.each(VECTORS)("$name", async ({ blob, hashes }) => {
    const { app, sent } = appReplying({
      data: Buffer.concat(signatures),
      sw: 0x9000,
    });
    const response = await app.signStakeNeuron(PATH, ...callsOf(blob));

    expect(response).toEqual({
      returnCode: LedgerError.NoErrors,
      errorMessage: "No errors",
      approve: {
        RequestHash: signed(hashes[0]),
        RequestSignatureRS: signatures[0],
        StatusReadHash: signed(hashes[1]),
        StatusReadSignatureRS: signatures[1],
      },
      createNeuron: {
        RequestHash: signed(hashes[2]),
        RequestSignatureRS: signatures[2],
        StatusReadHash: signed(hashes[3]),
        StatusReadSignatureRS: signatures[3],
      },
    });

    expect(sent.every(({ ins, p2 }) => ins === 0x09 && p2 === 0)).toBe(true);
    expect(sent.map(({ p1 }) => p1)).toEqual([
      0,
      ...Array(sent.length - 2).fill(1),
      2,
    ]);
    expect(sent[0].data.toString("hex")).toBe(SERIALIZED_PATH);
    expect(
      Buffer.concat(sent.slice(1).map(({ data }) => data)).toString("hex"),
    ).toBe(blob);
  });

  it("reports why the device refused the calls", async () => {
    const { app } = appReplying({
      data: Buffer.from("Unexpected value"),
      sw: 0x6984,
    });
    const response = await app.signStakeNeuron(PATH, approve, createNeuron);
    expect(response.returnCode).toBe(LedgerError.DataIsInvalid);
    expect(response.errorMessage).toMatch(/ : Unexpected value$/);
    expect(response.approve).toBeUndefined();
  });

  it.each([
    ["the user rejects", 0x6986, "Transaction rejected"],
    ["the app is too old", 0x6d00, "Instruction not supported"],
  ])("returns a plain value when %s", async (_name, sw, errorMessage) => {
    const { app } = appReplying({ sw });
    const response = await app.signStakeNeuron(PATH, approve, createNeuron);
    expect(structuredClone(response)).toEqual({ returnCode: sw, errorMessage });
  });

  it("does not accept a reply of another length", async () => {
    const { app } = appReplying({ data: signatures[0], sw: 0x9000 });
    const response = await app.signStakeNeuron(PATH, approve, createNeuron);
    expect(response).toEqual({
      returnCode: LedgerError.ExecutionError,
      errorMessage: "Expected 4 signatures, received 64 bytes",
    });
  });

  it("sends nothing when a request cannot be hashed", async () => {
    const { app, sent } = appReplying({ sw: 0x9000 });
    await expect(
      app.signStakeNeuron(PATH, approve, {
        ...createNeuron,
        checkStatus: Buffer.from("beef", "hex"),
      }),
    ).rejects.toThrow(ResponseError);
    expect(sent).toHaveLength(0);
  });
});
