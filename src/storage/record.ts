// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * High-performance binary row serialization.
 * Encodes typed columns into compact Uint8Array payloads for Slotted Pages.
 */

export enum DataType {
  NULL = 0,
  INT32 = 1,
  INT64 = 2,
  FLOAT64 = 3,
  TEXT = 4,
  BLOB = 5,
  BOOLEAN = 6,
  JSON = 7,
}

export type Value = null | number | bigint | string | boolean | Uint8Array | Record<string, any> | any[];

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class RecordCodec {
  /**
   * Serialize an array of column values into a compact binary buffer
   */
  static encode(values: Value[]): Uint8Array {
    const totalCols = values.length;
    // Calculate required buffer size
    let payloadSize = 2; // uint16 column count

    // Header per column: 1 byte type + (if string/blob/json: 4 bytes length)
    for (const val of values) {
      if (val === null || val === undefined) {
        payloadSize += 1;
      } else if (typeof val === 'boolean') {
        payloadSize += 2; // type + uint8
      } else if (typeof val === 'number') {
        if (Number.isInteger(val) && val >= -2147483648 && val <= 2147483647) {
          payloadSize += 5; // type + int32
        } else {
          payloadSize += 9; // type + float64
        }
      } else if (typeof val === 'bigint') {
        payloadSize += 9; // type + int64
      } else if (typeof val === 'string') {
        const bytes = encoder.encode(val);
        payloadSize += 5 + bytes.byteLength; // type + uint32 len + bytes
      } else if (val instanceof Uint8Array) {
        payloadSize += 5 + val.byteLength;
      } else if (typeof val === 'object') {
        // JSON
        const jsonStr = JSON.stringify(val);
        const bytes = encoder.encode(jsonStr);
        payloadSize += 5 + bytes.byteLength;
      }
    }

    const buffer = new Uint8Array(payloadSize);
    const view = new DataView(buffer.buffer, buffer.byteOffset, payloadSize);

    view.setUint16(0, totalCols, true);
    let offset = 2;

    for (const val of values) {
      if (val === null || val === undefined) {
        buffer[offset++] = DataType.NULL;
      } else if (typeof val === 'boolean') {
        buffer[offset++] = DataType.BOOLEAN;
        buffer[offset++] = val ? 1 : 0;
      } else if (typeof val === 'number') {
        if (Number.isInteger(val) && val >= -2147483648 && val <= 2147483647) {
          buffer[offset++] = DataType.INT32;
          view.setInt32(offset, val, true);
          offset += 4;
        } else {
          buffer[offset++] = DataType.FLOAT64;
          view.setFloat64(offset, val, true);
          offset += 8;
        }
      } else if (typeof val === 'bigint') {
        buffer[offset++] = DataType.INT64;
        view.setBigInt64(offset, val, true);
        offset += 8;
      } else if (typeof val === 'string') {
        buffer[offset++] = DataType.TEXT;
        const bytes = encoder.encode(val);
        view.setUint32(offset, bytes.byteLength, true);
        offset += 4;
        buffer.set(bytes, offset);
        offset += bytes.byteLength;
      } else if (val instanceof Uint8Array) {
        buffer[offset++] = DataType.BLOB;
        view.setUint32(offset, val.byteLength, true);
        offset += 4;
        buffer.set(val, offset);
        offset += val.byteLength;
      } else if (typeof val === 'object') {
        buffer[offset++] = DataType.JSON;
        const bytes = encoder.encode(JSON.stringify(val));
        view.setUint32(offset, bytes.byteLength, true);
        offset += 4;
        buffer.set(bytes, offset);
        offset += bytes.byteLength;
      }
    }

    return buffer;
  }

  /**
   * Decode binary buffer back into values array
   */
  static decode(buffer: Uint8Array): Value[] {
    const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    const colCount = view.getUint16(0, true);
    const values: Value[] = new Array(colCount);

    let offset = 2;
    for (let i = 0; i < colCount; i++) {
      const type = buffer[offset++];

      switch (type) {
        case DataType.NULL:
          values[i] = null;
          break;
        case DataType.BOOLEAN:
          values[i] = buffer[offset++] === 1;
          break;
        case DataType.INT32:
          values[i] = view.getInt32(offset, true);
          offset += 4;
          break;
        case DataType.FLOAT64:
          values[i] = view.getFloat64(offset, true);
          offset += 8;
          break;
        case DataType.INT64:
          values[i] = view.getBigInt64(offset, true);
          offset += 8;
          break;
        case DataType.TEXT: {
          const len = view.getUint32(offset, true);
          offset += 4;
          values[i] = decoder.decode(buffer.subarray(offset, offset + len));
          offset += len;
          break;
        }
        case DataType.BLOB: {
          const len = view.getUint32(offset, true);
          offset += 4;
          values[i] = buffer.slice(offset, offset + len);
          offset += len;
          break;
        }
        case DataType.JSON: {
          const len = view.getUint32(offset, true);
          offset += 4;
          const jsonStr = decoder.decode(buffer.subarray(offset, offset + len));
          values[i] = JSON.parse(jsonStr);
          offset += len;
          break;
        }
        default:
          throw new Error(`Unknown column data type tag: ${type}`);
      }
    }

    return values;
  }
}
