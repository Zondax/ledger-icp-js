import { readFileSync } from "fs";
import { resolve } from "path";

import { LedgerError } from "@zondax/ledger-js";

import InternetComputerApp, { type PolledCall } from "../src";

const PATH = "m/44'/223'/0'/0/0";
const SERIALIZED_PATH = "2c000080df000080000000800000000000000000";

/**
 * From the tests of the Ledger app (tests/stake_neuron_gen.py --zemu). `blob` is what the
 * device expects to receive.
 */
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
  return [
    { checkStatus: parts[0], request: parts[1] },
    { checkStatus: parts[2], request: parts[3] },
  ];
}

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

describe("signStakeNeuron", () => {
  it.each(VECTORS)("$name", async ({ blob }) => {
    const { app, sent } = appReplying({
      data: Buffer.concat(signatures),
      sw: 0x9000,
    });
    const response = await app.signStakeNeuron(PATH, ...callsOf(blob));

    expect(response).toEqual({
      returnCode: LedgerError.NoErrors,
      errorMessage: "No errors",
      approve: {
        RequestSignatureRS: signatures[0],
        StatusReadSignatureRS: signatures[1],
      },
      createNeuron: {
        RequestSignatureRS: signatures[2],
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
});
