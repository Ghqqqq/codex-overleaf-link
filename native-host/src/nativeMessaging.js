'use strict';

const MAX_NATIVE_OUTPUT_MESSAGE_BYTES = 1024 * 1024;
const MAX_NATIVE_INPUT_MESSAGE_BYTES = 128 * 1024 * 1024;
const MAX_NATIVE_BUFFER_BYTES = 160 * 1024 * 1024;
const FRAME_HEADER_BYTES = 4;

function encodeMessage(message) {
  const payload = Buffer.from(JSON.stringify(message), 'utf8');
  if (payload.length > MAX_NATIVE_OUTPUT_MESSAGE_BYTES) {
    throw new Error(`Native message frame is too large: ${payload.length} bytes`);
  }
  const frame = Buffer.alloc(FRAME_HEADER_BYTES + payload.length);
  frame.writeUInt32LE(payload.length, 0);
  payload.copy(frame, FRAME_HEADER_BYTES);
  return frame;
}

function decodeFrames(buffer) {
  assertBufferedBytes(buffer.length);

  const messages = [];
  let offset = 0;

  while (buffer.length - offset >= FRAME_HEADER_BYTES) {
    const length = readFrameLength(buffer, offset);
    const frameStart = offset + FRAME_HEADER_BYTES;
    const frameEnd = frameStart + length;

    if (buffer.length < frameEnd) {
      break;
    }

    messages.push(parseFramePayload(buffer.subarray(frameStart, frameEnd)));
    offset = frameEnd;
  }

  return {
    messages,
    remainder: buffer.subarray(offset)
  };
}

// Streaming form of decodeFrames for stdin. Chunks are kept by reference with a
// running byte count; the header is read once four bytes are available, and a
// frame is copied at most once, when it is complete. Work stays linear in the
// input size however the stream is chunked. Invalid input throws the same
// errors as decodeFrames and discards everything buffered.
function createFrameDecoder() {
  let chunks = [];
  let bufferedBytes = 0;
  let frameLength = -1;

  function reset() {
    chunks = [];
    bufferedBytes = 0;
    frameLength = -1;
  }

  function readHeader() {
    if (chunks[0].length >= FRAME_HEADER_BYTES) return chunks[0];
    const header = Buffer.alloc(FRAME_HEADER_BYTES);
    let copied = 0;
    for (let index = 0; copied < FRAME_HEADER_BYTES; index += 1) {
      copied += chunks[index].copy(header, copied, 0, FRAME_HEADER_BYTES - copied);
    }
    return header;
  }

  function take(byteCount) {
    const first = chunks[0];
    if (first.length >= byteCount) {
      if (first.length === byteCount) chunks.shift();
      else chunks[0] = first.subarray(byteCount);
      bufferedBytes -= byteCount;
      return first.subarray(0, byteCount);
    }
    const frame = Buffer.allocUnsafe(byteCount);
    let copied = 0;
    let consumed = 0;
    while (copied < byteCount) {
      const chunk = chunks[consumed];
      const count = chunk.copy(frame, copied, 0, byteCount - copied);
      copied += count;
      if (count < chunk.length) {
        chunks[consumed] = chunk.subarray(count);
      } else {
        consumed += 1;
      }
    }
    chunks.splice(0, consumed);
    bufferedBytes -= byteCount;
    return frame;
  }

  function push(chunk) {
    const messages = [];
    if (!chunk?.length) return messages;
    chunks.push(chunk);
    bufferedBytes += chunk.length;
    try {
      assertBufferedBytes(bufferedBytes);
      while (true) {
        if (frameLength < 0) {
          if (bufferedBytes < FRAME_HEADER_BYTES) break;
          frameLength = readFrameLength(readHeader(), 0);
        }
        if (bufferedBytes < FRAME_HEADER_BYTES + frameLength) break;
        const frame = take(FRAME_HEADER_BYTES + frameLength);
        frameLength = -1;
        messages.push(parseFramePayload(frame.subarray(FRAME_HEADER_BYTES)));
      }
    } catch (error) {
      reset();
      throw error;
    }
    return messages;
  }

  return { push };
}

function assertBufferedBytes(length) {
  if (length > MAX_NATIVE_BUFFER_BYTES) {
    throw new Error(`Native message buffer is too large: ${length} bytes`);
  }
}

function readFrameLength(buffer, offset) {
  const length = buffer.readUInt32LE(offset);
  if (length > MAX_NATIVE_INPUT_MESSAGE_BYTES) {
    throw new Error(`Native message frame is too large: ${length} bytes`);
  }
  return length;
}

function parseFramePayload(payload) {
  try {
    return JSON.parse(payload.toString('utf8'));
  } catch (error) {
    throw new Error(`Invalid JSON in native message: ${error.message}`);
  }
}

module.exports = {
  MAX_NATIVE_BUFFER_BYTES,
  MAX_NATIVE_INPUT_MESSAGE_BYTES,
  MAX_NATIVE_MESSAGE_BYTES: MAX_NATIVE_OUTPUT_MESSAGE_BYTES,
  MAX_NATIVE_OUTPUT_MESSAGE_BYTES,
  createFrameDecoder,
  decodeFrames,
  encodeMessage
};
