import { LedgerError, ResponseError } from "@zondax/ledger-js";
// Not node's crypto: this package also runs in browsers and React Native
import { sha256 } from "@noble/hashes/sha2";

/** The CBOR that IC requests are made of. Anything else is refused. */
type CborValue =
  bigint | string | Uint8Array | CborValue[] | Map<string, CborValue>;

const invalid = (reason: string) =>
  new ResponseError(LedgerError.DataIsInvalid, `Invalid request: ${reason}`);

class CborReader {
  private offset = 0;
  private readonly data: Uint8Array;

  constructor(data: Uint8Array) {
    this.data = data;
  }

  get done(): boolean {
    return this.offset === this.data.length;
  }

  private take(length: number): Uint8Array {
    if (length > this.data.length - this.offset) {
      throw invalid("the CBOR is cut short");
    }
    const bytes = this.data.subarray(this.offset, this.offset + length);
    this.offset += length;
    return bytes;
  }

  read(): CborValue {
    const head = this.take(1)[0];
    const major = head >> 5;
    const info = head & 0x1f;

    let argument = BigInt(info);
    if (info >= 24) {
      if (info > 27) throw invalid("unsupported CBOR length");
      argument = 0n;
      for (const byte of this.take(1 << (info - 24))) {
        argument = (argument << 8n) | BigInt(byte);
      }
    }
    // Only an integer can be larger than the data
    if (major !== 0 && major !== 6 && argument > BigInt(this.data.length)) {
      throw invalid("the CBOR is cut short");
    }

    switch (major) {
      case 0:
        return argument;
      case 2:
        return this.take(Number(argument));
      case 3:
        return Buffer.from(this.take(Number(argument))).toString("utf8");
      case 4: {
        const items: CborValue[] = [];
        for (let i = 0n; i < argument; i += 1n) items.push(this.read());
        return items;
      }
      case 5: {
        const map = new Map<string, CborValue>();
        for (let i = 0n; i < argument; i += 1n) {
          const key = this.read();
          if (typeof key !== "string" || map.has(key)) {
            throw invalid("unexpected CBOR map key");
          }
          map.set(key, this.read());
        }
        return map;
      }
      case 6: // a tag, such as the self-described CBOR one, then its value
        return this.read();
      default:
        throw invalid("unsupported CBOR type");
    }
  }
}

function leb128(value: bigint): Uint8Array {
  const out: number[] = [];
  let rest = value;
  do {
    const byte = Number(rest & 0x7fn);
    rest >>= 7n;
    out.push(rest > 0n ? byte | 0x80 : byte);
  } while (rest > 0n);
  return Uint8Array.from(out);
}

function hashValue(value: CborValue): Uint8Array {
  if (typeof value === "bigint") return sha256(leb128(value));
  if (typeof value === "string") return sha256(Buffer.from(value, "utf8"));
  if (value instanceof Uint8Array) return sha256(value);
  if (Array.isArray(value)) return sha256(Buffer.concat(value.map(hashValue)));
  throw invalid("unexpected map in the content");
}

/**
 * The request id of a CBOR envelope.
 * https://internetcomputer.org/docs/references/ic-interface-spec#request-id
 */
export function requestId(envelope: Uint8Array): Buffer {
  const reader = new CborReader(envelope);
  const root = reader.read();
  const content = root instanceof Map ? root.get("content") : undefined;
  if (!(content instanceof Map) || !reader.done) {
    throw invalid("not an envelope with a content");
  }

  const fields = [...content].map(([key, value]) =>
    Buffer.concat([sha256(Buffer.from(key, "utf8")), hashValue(value)]),
  );
  fields.sort(Buffer.compare);
  return Buffer.from(sha256(Buffer.concat(fields)));
}

/**
 * The hash that the device signs for an envelope. It is what `signUpdateCall` returns as
 * `RequestHash` and `StatusReadHash`: SHA-256 of the request id with its domain separator.
 */
export function signedHash(envelope: Uint8Array): Buffer {
  return Buffer.from(
    sha256(
      Buffer.concat([
        Buffer.from("\x0Aic-request", "ascii"),
        requestId(envelope),
      ]),
    ),
  );
}
