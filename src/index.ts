/** ******************************************************************************
 *  (c) 2019-2020 Zondax AG
 *  (c) 2016-2017 Ledger
 *
 *  Licensed under the Apache License, Version 2.0 (the "License");
 *  you may not use this file except in compliance with the License.
 *  You may obtain a copy of the License at
 *
 *      http://www.apache.org/licenses/LICENSE-2.0
 *
 *  Unless required by applicable law or agreed to in writing, software
 *  distributed under the License is distributed on an "AS IS" BASIS,
 *  WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 *  See the License for the specific language governing permissions and
 *  limitations under the License.
 ******************************************************************************* */
import { HASHLEN, PREHASH_LEN, SIGRSLEN } from "./consts";
import {
  type ICPIns,
  type PolledCall,
  type SignedCall,
  type TokenInfo,
  type ResponseAddress,
  type ResponseVersion,
  type ResponseAppInfo,
  type ResponseDeviceInfo,
  type ResponseSign,
  type ResponseSignUpdateCall,
  type ResponseSignStakeNeuron,
  type ResponseTokenRegistry,
  type ResponseTokenRegistrySize,
} from "./types";

import GenericApp, {
  type ConstructorParams,
  errorCodeToString,
  LedgerError,
  PAYLOAD_TYPE,
  ResponseError,
  type LedgerTransport,
} from "@zondax/ledger-js";
import {
  processGetAddrResponse,
  processTokenRegistrySizeResponse,
  processTokenInfoResponse,
  toResponse,
} from "./helper";

export * from "./types";
export { SIGN_VALUES_P2 } from "./consts";

/**
 * Generic in the transport so `app.transport` keeps the caller's own type.
 *
 * `BaseApp` declares `readonly transport: LedgerTransport`, so without this the widened
 * constructor would narrow the inherited field as a side effect and `app.transport.close()`
 * -- fine today -- would stop compiling. Re-declaring it as `T`, inferred from the argument,
 * keeps every member of whatever was passed in: hw-transport's and a DMK transport's alike.
 */
export default class InternetComputerApp<
  T extends LedgerTransport = LedgerTransport,
> extends GenericApp {
  declare readonly transport: T;

  readonly INS!: ICPIns;
  constructor(transport: T) {
    if (transport == null) throw new Error("Transport has not been defined");

    const params: ConstructorParams = {
      cla: 0x11,
      ins: {
        GET_VERSION: 0x00,
        GET_ADDR_SECP256K1: 0x01,
        SIGN_SECP256K1: 0x02,
        SIGN_COMBINED: 0x03,
        SAVE_CONSENT: 0x04,
        SAVE_CANISTER_CALL: 0x05,
        SAVE_CERITIFACE_AND_VERIFY: 0x06,
        GET_REGISTRY_LEN: 0x07,
        GET_TOKEN_I: 0x08,
        SIGN_STAKE_NEURON: 0x09,
      },
      p1Values: {
        ONLY_RETRIEVE: 0x00,
        SHOW_ADDRESS_IN_DEVICE: 0x01,
      },
      acceptedPathLengths: [5],
      chunkSize: 250,
    };
    super(transport, params);
  }

  /**
   * Returns the version with `returnCode` / `errorMessage`, as this SDK always has.
   *
   * BaseApp 1.x throws a ResponseError on failure and returns a bare version on success.
   * This SDK's contract -- relied on by its zemu tests and by dfinity's hardware-wallet-cli
   * -- is that both paths resolve to a value carrying `returnCode`. Restored here.
   */
  async getVersion(): Promise<ResponseVersion> {
    try {
      const version = await super.getVersion();
      return {
        ...version,
        returnCode: LedgerError.NoErrors,
        errorMessage: errorCodeToString(LedgerError.NoErrors),
      };
    } catch (e) {
      return toResponse(e);
    }
  }

  /**
   * Returns app info with `returnCode` / `errorMessage`, as this SDK always has.
   *
   * One special case is preserved from the 0.2.x contract: an unrecognised format ID used
   * to come back as `returnCode: 0x9001`. BaseApp 1.x throws a ResponseError
   * (TechnicalProblem) for it instead, so that is mapped back to the historical code.
   */
  async appInfo(): Promise<ResponseAppInfo> {
    try {
      const info = await super.appInfo();
      return {
        ...info,
        returnCode: LedgerError.NoErrors,
        errorMessage: errorCodeToString(LedgerError.NoErrors),
      };
    } catch (e) {
      // ledger-js attaches no structured marker to this one -- it throws
      // `ResponseError(TechnicalProblem, 'Format ID not recognized')`, so the message text
      // is the only thing telling it apart from any other technical problem. Guard on the
      // code too, and note that a reword upstream turns this back into a plain 0x6F00.
      if (
        e instanceof ResponseError &&
        e.returnCode === LedgerError.TechnicalProblem &&
        e.errorMessage === "Format ID not recognized"
      ) {
        return { returnCode: 0x9001, errorMessage: e.errorMessage };
      }
      return toResponse(e);
    }
  }

  /**
   * Returns device info with `returnCode` / `errorMessage`, as this SDK always has.
   *
   * `0x6e00` means the command was sent while an app was open rather than the dashboard.
   * The 0.2.x contract returned it as a value with a specific message; BaseApp 1.x throws
   * it, so it is mapped back here with the same wording.
   */
  async deviceInfo(): Promise<ResponseDeviceInfo> {
    try {
      const info = await super.deviceInfo();
      return {
        ...info,
        returnCode: LedgerError.NoErrors,
        errorMessage: errorCodeToString(LedgerError.NoErrors),
      };
    } catch (e) {
      if (e instanceof ResponseError && e.returnCode === 0x6e00) {
        return {
          returnCode: 0x6e00,
          errorMessage: "This command is only available in the Dashboard",
        };
      }
      return toResponse(e);
    }
  }

  async getAddressAndPubKey(path: string): Promise<ResponseAddress> {
    const serializedPath = this.serializePath(path);
    return await this.transport
      .send(
        this.CLA,
        this.INS.GET_ADDR_SECP256K1,
        this.P1_VALUES.ONLY_RETRIEVE,
        0,
        serializedPath,
        [0x9000],
      )
      .then(processGetAddrResponse, toResponse);
  }

  async showAddressAndPubKey(path: string): Promise<ResponseAddress> {
    const serializedPath = this.serializePath(path);

    return await this.transport
      .send(
        this.CLA,
        this.INS.GET_ADDR_SECP256K1,
        this.P1_VALUES.SHOW_ADDRESS_IN_DEVICE,
        0,
        serializedPath,
        [LedgerError.NoErrors],
      )
      .then(processGetAddrResponse, toResponse);
  }

  /**
   * Sends one chunk of a signing payload.
   *
   * Renamed from `signSendChunk` at the `@zondax/ledger-js` 1.x upgrade: BaseApp gained a
   * `protected signSendChunk(ins, chunkIdx, chunkNum, chunk)` of its own, and this method
   * takes different arguments and returns a different shape, so the names collided. The
   * behaviour here is unchanged.
   */
  async signSendChunkTx(
    chunkIdx: number,
    chunkNum: number,
    chunk: Buffer,
    txtype: number,
    ins: number,
  ): Promise<ResponseSign> {
    let payloadType = PAYLOAD_TYPE.ADD;
    if (chunkIdx === 1) {
      payloadType = PAYLOAD_TYPE.INIT;
    }
    if (chunkIdx === chunkNum) {
      payloadType = PAYLOAD_TYPE.LAST;
    }

    return await this.transport
      .send(this.CLA, ins, payloadType, txtype, chunk, [
        LedgerError.NoErrors,
        LedgerError.DataIsInvalid,
        LedgerError.BadKeyHandle,
        LedgerError.SignVerifyError,
      ])
      .then((response: Buffer) => {
        const errorCodeData = response.subarray(-2);
        const returnCode = errorCodeData[0] * 256 + errorCodeData[1];
        let errorMessage = errorCodeToString(returnCode);

        let preSignHash = Buffer.alloc(0);
        let signatureRS = Buffer.alloc(0);
        let signatureDER = Buffer.alloc(0);

        if (
          returnCode === LedgerError.BadKeyHandle ||
          returnCode === LedgerError.DataIsInvalid ||
          returnCode === LedgerError.SignVerifyError
        ) {
          errorMessage = `${errorMessage} : ${response.subarray(0, response.length - 2).toString("ascii")}`;
        }

        if (returnCode === LedgerError.NoErrors && response.length > 2) {
          preSignHash = response.subarray(0, PREHASH_LEN);
          signatureRS = response.subarray(PREHASH_LEN, PREHASH_LEN + SIGRSLEN);
          signatureDER = response.subarray(
            PREHASH_LEN + SIGRSLEN + 1,
            response.length - 2,
          );
          return {
            preSignHash,
            signatureRS,
            signatureDER,
            returnCode,
            errorMessage,
          };
        }

        return {
          returnCode,
          errorMessage,
        };
      }, toResponse);
  }

  async sign(
    path: string,
    message: Buffer,
    txtype: number,
  ): Promise<ResponseSign> {
    const chunks = this.prepareChunks(path, message);
    return await this.signSendChunkTx(
      1,
      chunks.length,
      chunks[0],
      txtype % 256,
      this.INS.SIGN_SECP256K1,
    ).then(async (response) => {
      let result: ResponseSign = {
        returnCode: response.returnCode,
        errorMessage: response.errorMessage,
      };

      for (let i = 1; i < chunks.length; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        result = await this.signSendChunkTx(
          1 + i,
          chunks.length,
          chunks[i],
          txtype % 256,
          this.INS.SIGN_SECP256K1,
        );
        if (result.returnCode !== LedgerError.NoErrors) {
          break;
        }
      }
      return result;
    }, toResponse);
  }

  async signSendChunkUpdateCall(
    chunkIdx: number,
    chunkNum: number,
    chunk: Buffer,
    txtype: number,
  ): Promise<ResponseSignUpdateCall> {
    let payloadType = PAYLOAD_TYPE.ADD;
    if (chunkIdx === 1) {
      payloadType = PAYLOAD_TYPE.INIT;
    }
    if (chunkIdx === chunkNum) {
      payloadType = PAYLOAD_TYPE.LAST;
    }

    return await this.transport
      .send(this.CLA, this.INS.SIGN_COMBINED, payloadType, txtype, chunk, [
        LedgerError.NoErrors,
        LedgerError.DataIsInvalid,
        LedgerError.BadKeyHandle,
        LedgerError.SignVerifyError,
      ])
      .then((response: Buffer) => {
        const errorCodeData = response.subarray(-2);
        const returnCode = errorCodeData[0] * 256 + errorCodeData[1];
        let errorMessage = errorCodeToString(returnCode);

        let RequestHash = Buffer.alloc(0);
        let RequestSignatureRS = Buffer.alloc(0);
        let StatusReadHash = Buffer.alloc(0);
        let StatusReadSignatureRS = Buffer.alloc(0);

        if (
          returnCode === LedgerError.BadKeyHandle ||
          returnCode === LedgerError.DataIsInvalid ||
          returnCode === LedgerError.SignVerifyError
        ) {
          errorMessage = `${errorMessage} : ${response.subarray(0, response.length - 2).toString("ascii")}`;
        }

        if (returnCode === LedgerError.NoErrors && response.length > 2) {
          RequestHash = response.subarray(0, 32);
          RequestSignatureRS = response.subarray(32, 96);
          StatusReadHash = response.subarray(96, 128);
          StatusReadSignatureRS = response.subarray(128, 192);
          return {
            RequestHash,
            RequestSignatureRS,
            StatusReadHash,
            StatusReadSignatureRS,
            returnCode,
            errorMessage,
          };
        }

        return {
          returnCode,
          errorMessage,
        };
      }, toResponse);
  }

  async signUpdateCall(
    path: string,
    request: Buffer,
    checkStatus: Buffer,
    txtype: number,
  ): Promise<ResponseSignUpdateCall> {
    const message = Buffer.alloc(
      8 + request.byteLength + checkStatus.byteLength,
    );
    message.writeUInt32LE(checkStatus.byteLength, 0);
    checkStatus.copy(message, 4);
    message.writeUInt32LE(request.byteLength, 4 + checkStatus.byteLength);
    request.copy(message, 8 + checkStatus.byteLength);
    console.log(message.toString("hex"));
    const chunks = this.prepareChunks(path, message);
    return await this.signSendChunkTx(
      1,
      chunks.length,
      chunks[0],
      txtype % 256,
      this.INS.SIGN_SECP256K1,
    ).then(async (response) => {
      let result: ResponseSignUpdateCall = {
        returnCode: response.returnCode,
        errorMessage: response.errorMessage,
      };

      for (let i = 1; i < chunks.length; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        result = await this.signSendChunkUpdateCall(
          1 + i,
          chunks.length,
          chunks[i],
          txtype % 256,
        );
        if (result.returnCode !== LedgerError.NoErrors) {
          break;
        }
      }
      return result;
    }, toResponse);
  }

  /**
   * Stakes a neuron: signs an `icrc2_approve` on the ICP ledger and the `create_neuron` on
   * NNS governance that spends it, which the user reviews and approves as one operation.
   *
   * The device refuses calls that do not belong together, and `create_neuron` through any
   * other method.
   *
   * For each call it returns what `signUpdateCall` does: the hash and the signature of the
   * call and of its read_state. The device sends all of it in one reply of 384 bytes, more
   * than the 256 of a short APDU, so the transport must not cap the length of a reply.
   */
  async signStakeNeuron(
    path: string,
    approve: PolledCall,
    createNeuron: PolledCall,
  ): Promise<ResponseSignStakeNeuron> {
    // The device reads each read_state before its call
    const message = Buffer.concat(
      [
        approve.checkStatus,
        approve.request,
        createNeuron.checkStatus,
        createNeuron.request,
      ].flatMap((envelope) => {
        const length = Buffer.alloc(4);
        length.writeUInt32LE(envelope.byteLength);
        return [length, envelope];
      }),
    );
    const chunks = this.prepareChunks(path, message);

    try {
      let response = Buffer.alloc(0);
      for (let i = 0; i < chunks.length; i += 1) {
        let payloadType = PAYLOAD_TYPE.ADD;
        if (i === 0) {
          payloadType = PAYLOAD_TYPE.INIT;
        } else if (i === chunks.length - 1) {
          payloadType = PAYLOAD_TYPE.LAST;
        }

        // eslint-disable-next-line no-await-in-loop
        const reply = await this.transport.send(
          this.CLA,
          this.INS.SIGN_STAKE_NEURON,
          payloadType,
          0,
          chunks[i],
          [
            LedgerError.NoErrors,
            LedgerError.DataIsInvalid,
            LedgerError.BadKeyHandle,
            LedgerError.SignVerifyError,
          ],
        );
        response = Buffer.from(reply.subarray(0, -2));
        const returnCode = reply.readUInt16BE(reply.length - 2);
        if (returnCode !== LedgerError.NoErrors) {
          return {
            returnCode,
            errorMessage: `${errorCodeToString(returnCode)} : ${response.toString("ascii")}`,
          };
        }
      }

      // For each call: its hash and signature, then those of its read_state
      const signedLength = HASHLEN + SIGRSLEN;
      if (response.length !== 4 * signedLength) {
        return {
          returnCode: LedgerError.ExecutionError,
          errorMessage: `Expected 4 hashes and signatures (${4 * signedLength} bytes), received ${response.length} bytes`,
        };
      }
      const hash = (i: number) =>
        response.subarray(i * signedLength, i * signedLength + HASHLEN);
      const signature = (i: number) =>
        response.subarray(i * signedLength + HASHLEN, (i + 1) * signedLength);
      const signedCall = (i: number): SignedCall => ({
        RequestHash: hash(i),
        RequestSignatureRS: signature(i),
        StatusReadHash: hash(i + 1),
        StatusReadSignatureRS: signature(i + 1),
      });

      return {
        approve: signedCall(0),
        createNeuron: signedCall(2),
        returnCode: LedgerError.NoErrors,
        errorMessage: errorCodeToString(LedgerError.NoErrors),
      };
    } catch (e) {
      return toResponse(e);
    }
  }

  async sendChunk(
    chunkIdx: number,
    chunkNum: number,
    chunk: Buffer,
    ins: number,
  ) {
    let payloadType = PAYLOAD_TYPE.ADD;
    const p2 = 0;
    if (chunkIdx === 1) {
      payloadType = PAYLOAD_TYPE.INIT;
    }
    if (chunkIdx === chunkNum) {
      payloadType = PAYLOAD_TYPE.LAST;
    }

    return await this.transport
      .send(this.CLA, ins, payloadType, p2, chunk, [
        LedgerError.NoErrors,
        LedgerError.DataIsInvalid,
        LedgerError.BadKeyHandle,
        LedgerError.SignVerifyError,
      ])
      .then((response: Buffer) => {
        const errorCodeData = response.subarray(-2);
        const returnCode = errorCodeData[0] * 256 + errorCodeData[1];
        let errorMessage = errorCodeToString(returnCode);

        return {
          returnCode,
          errorMessage,
        };
      }, toResponse);
  }

  async sendData(
    path: string,
    data: string,
    instruction: number,
  ): Promise<ResponseSign> {
    const data_buf = Buffer.from(data, "hex");
    const chunks = this.prepareChunks(path, data_buf);
    return await this.sendChunk(1, chunks.length, chunks[0], instruction).then(
      async (response) => {
        let result = {
          returnCode: response.returnCode,
          errorMessage: response.errorMessage,
        };
        for (let i = 1; i < chunks.length; i += 1) {
          // eslint-disable-next-line no-await-in-loop
          result = await this.sendChunk(
            1 + i,
            chunks.length,
            chunks[i],
            instruction,
          );
          if (result.returnCode !== LedgerError.NoErrors) {
            break;
          }
        }
        return result;
      },
      toResponse,
    );
  }

  async sendCertificateAndSig(
    path: string,
    data: string,
  ): Promise<ResponseSign> {
    const chunks = this.prepareChunks(path, Buffer.from(data, "hex"));
    return await this.signSendChunkTx(
      1,
      chunks.length,
      chunks[0],
      0,
      this.INS.SAVE_CERITIFACE_AND_VERIFY,
    ).then(async (response) => {
      let result = {
        returnCode: response.returnCode,
        errorMessage: response.errorMessage,
      };
      for (let i = 1; i < chunks.length; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        result = await this.signSendChunkTx(
          1 + i,
          chunks.length,
          chunks[i],
          0,
          this.INS.SAVE_CERITIFACE_AND_VERIFY,
        );
        if (result.returnCode !== LedgerError.NoErrors) {
          break;
        }
      }
      return result;
    }, toResponse);
  }

  async signBls(
    path: string,
    consent_request: string,
    canister_call: string,
    certificate: string,
  ): Promise<ResponseSign> {
    // Check if all strings are not empty
    if (!consent_request || !canister_call || !certificate) {
      throw new Error("All parameters must be non-empty strings");
    }
    let result: ResponseSign;

    // Send consent_request
    result = await this.sendData(path, consent_request, this.INS.SAVE_CONSENT);
    if (result.returnCode !== LedgerError.NoErrors) return result;

    // Send canister_call
    result = await this.sendData(
      path,
      canister_call,
      this.INS.SAVE_CANISTER_CALL,
    );
    if (result.returnCode !== LedgerError.NoErrors) return result;

    // Send certificate and sign
    return await this.sendCertificateAndSig(path, certificate);
  }

  async _getTokenRegistrySize(): Promise<ResponseTokenRegistrySize> {
    return await this.transport
      .send(this.CLA, this.INS.GET_REGISTRY_LEN, 0, 0)
      .then(processTokenRegistrySizeResponse, toResponse);
  }

  async tokenRegistry(): Promise<ResponseTokenRegistry> {
    const registrySize = await this._getTokenRegistrySize();
    if (
      registrySize.returnCode !== LedgerError.NoErrors ||
      registrySize.RegistrySize === undefined
    ) {
      return {
        returnCode: registrySize.returnCode,
        errorMessage: registrySize.errorMessage,
      };
    }

    let tokenRegistry: TokenInfo[] = [];

    for (let i = 0; i < registrySize.RegistrySize; i += 1) {
      const response = await this.transport
        .send(this.CLA, this.INS.GET_TOKEN_I, i, 0)
        .then(
          (response: Buffer) => processTokenInfoResponse(response),
          (error: unknown) => toResponse(error),
        );

      // Type guard to check if response is ResponseTokenInfo
      if (
        !response ||
        "tokenInfo" in response === false ||
        response.returnCode !== LedgerError.NoErrors
      ) {
        return {
          returnCode: response?.returnCode || LedgerError.ExecutionError,
          errorMessage: response?.errorMessage || "Failed to get token info",
        };
      }

      // At this point TypeScript knows response has tokenInfo
      if (response.tokenInfo) {
        tokenRegistry.push(response.tokenInfo);
      }
    }

    return {
      returnCode: LedgerError.NoErrors,
      errorMessage: "No errors",
      tokenRegistry: tokenRegistry,
    };
  }
}
