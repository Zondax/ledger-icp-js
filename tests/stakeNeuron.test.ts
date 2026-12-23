import { readFileSync } from "fs";
import { resolve } from "path";

import { LedgerError } from "@zondax/ledger-js";

import InternetComputerApp, { type PolledCall } from "../src";

const PATH = "m/44'/223'/0'/0/0";
const SERIALIZED_PATH = "2c000080df000080000000800000000000000000";

/** From the tests of the Ledger app. `blob` is what the device expects to receive. */
const VECTORS: { name: string; blob: string }[] = JSON.parse(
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
  // Each call follows the read_state that polls it, the approve first
  expect(parts.map((part) => part.includes("read_state"))).toEqual([
    true,
    false,
    true,
    false,
  ]);
  expect(parts[1].includes("icrc2_approve")).toBe(true);
  expect(parts[3].includes("create_neuron")).toBe(true);
  return [
    { checkStatus: parts[0], request: parts[1] },
    { checkStatus: parts[2], request: parts[3] },
  ];
}

type Reply = { data?: Buffer; sw: number };

/**
 * Answers 9000 to every chunk but the last one, which gets `last`. `early` replaces the
 * answer to the chunk at that position.
 */
function appReplying(last: Reply, early?: Reply & { at: number }) {
  const sent: {
    cla: number;
    ins: number;
    p1: number;
    p2: number;
    data: Buffer;
  }[] = [];
  const send = async (
    cla: number,
    ins: number,
    p1: number,
    p2: number,
    data: Buffer = Buffer.alloc(0),
    statusList: number[] = [LedgerError.NoErrors],
  ): Promise<Buffer> => {
    sent.push({ cla, ins, p1, p2, data });
    let reply: Reply = p1 === 2 ? last : { sw: 0x9000 };
    if (early && sent.length - 1 === early.at) {
      reply = early;
    }
    if (!statusList.includes(reply.sw)) {
      throw Object.assign(new Error("status"), { statusCode: reply.sw });
    }
    const sw = Buffer.alloc(2);
    sw.writeUInt16BE(reply.sw);
    return Buffer.concat([reply.data ?? Buffer.alloc(0), sw]);
  };
  return { app: new InternetComputerApp({ send }), sent };
}

const hashes = [5, 6, 7, 8].map((i) => Buffer.alloc(32, i));
const signatures = [1, 2, 3, 4].map((i) => Buffer.alloc(64, i));
// What the device replies: hash and signature for each of the four requests
const signed = Buffer.concat(
  hashes.flatMap((hash, i) => [hash, signatures[i]]),
);
const [approve, createNeuron] = callsOf(VECTORS[0].blob);

describe("signStakeNeuron", () => {
  it.each(VECTORS)("$name", async ({ blob }) => {
    const { app, sent } = appReplying({ data: signed, sw: 0x9000 });
    const response = await app.signStakeNeuron(PATH, ...callsOf(blob));

    expect(signed).toHaveLength(384);
    expect(response).toEqual({
      returnCode: LedgerError.NoErrors,
      errorMessage: "No errors",
      approve: {
        RequestHash: hashes[0],
        RequestSignatureRS: signatures[0],
        StatusReadHash: hashes[1],
        StatusReadSignatureRS: signatures[1],
      },
      createNeuron: {
        RequestHash: hashes[2],
        RequestSignatureRS: signatures[2],
        StatusReadHash: hashes[3],
        StatusReadSignatureRS: signatures[3],
      },
    });

    expect(
      sent.every(
        ({ cla, ins, p2 }) => cla === 0x11 && ins === 0x09 && p2 === 0,
      ),
    ).toBe(true);
    expect(sent.slice(1).every(({ data }) => data.length <= 250)).toBe(true);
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

  it("returns a plain value when the user rejects", async () => {
    const { app } = appReplying({ sw: 0x6986 });
    const response = await app.signStakeNeuron(PATH, approve, createNeuron);
    expect(structuredClone(response)).toEqual({
      returnCode: 0x6986,
      errorMessage: "Transaction rejected",
    });
  });

  it("stops at the first chunk when the app is too old", async () => {
    const { app, sent } = appReplying(
      { data: signed, sw: 0x9000 },
      { at: 0, sw: 0x6d00 },
    );
    const response = await app.signStakeNeuron(PATH, approve, createNeuron);
    expect(structuredClone(response)).toEqual({
      returnCode: 0x6d00,
      errorMessage: "Instruction not supported",
    });
    expect(sent).toHaveLength(1);
  });

  it("sends nothing more after a chunk the device refuses", async () => {
    const { app, sent } = appReplying(
      { data: signed, sw: 0x9000 },
      { at: 2, sw: 0x6984 },
    );
    const response = await app.signStakeNeuron(PATH, approve, createNeuron);
    expect(response.returnCode).toBe(LedgerError.DataIsInvalid);
    expect(response.approve).toBeUndefined();
    expect(sent).toHaveLength(3);
  });

  it("does not accept a reply of another length", async () => {
    // The four signatures alone, as an app from before the hashes were added replied
    const { app } = appReplying({
      data: Buffer.concat(signatures),
      sw: 0x9000,
    });
    const response = await app.signStakeNeuron(PATH, approve, createNeuron);
    expect(response).toEqual({
      returnCode: LedgerError.ExecutionError,
      errorMessage:
        "Expected 4 hashes and signatures (384 bytes), received 256 bytes",
    });
  });
});
