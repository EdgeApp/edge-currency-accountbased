import { recover } from '@bitcoinerlab/secp256k1'
import { blake2AsU8a } from '@polkadot/util-crypto'
import { Cell, loadMessage, loadMessageRelaxed } from '@ton/core'
import { decodeObj } from 'algosdk'
import { createHash, createPublicKey, verify as verifySignature } from 'crypto'
import { EdgeTransaction } from 'edge-core-js/types'
import { base16, base32, base64 } from 'rfc4648'

import { getClientCaseAddresses } from './clientCaseServers'
import { toHex } from './fetchCaseFixtures'
import { getFetchCaseAddresses } from './fetchCaseServers'

// Readers of signed sends that use neither the engines nor the code that
// signed, and the addresses that the sends go to. Only Algorand's msgpack and
// TON's cells are read with the library that wrote them.

/** Throws for an odd digit and for anything that is not hex. */
function fromHex(text: string): Uint8Array {
  return base16.parse(text)
}

/** Reads base32 in either case and without its padding. */
function fromBase32(text: string): Uint8Array {
  return base32.parse(text.toUpperCase(), { loose: true })
}

// ---------------------------------------------------------------------
// Algorand
// ---------------------------------------------------------------------

export const ALGORAND_USDC = '31566704'

/** The public key inside `otherAddress` of `clientCaseServers.ts`. */
export const ALGORAND_RECIPIENT_KEY = '07'.repeat(32)

/** The genesis hash of Algorand's main network, in hex. */
export const ALGORAND_GENESIS_HASH =
  'c061c4d8fc1dbdded2d7604be4568e3f6d041987ac37bde4b620b5ab39248adf'

/** Everything before the public key in the DER form of an Ed25519 key. */
const ED25519_DER_PREFIX = '302a300506032b6570032100'

// A signed transaction is a msgpack map of `sig`, with 64 bytes, and `txn`:
const ALGORAND_SIG_PREFIX = '82a3736967c440'
const ALGORAND_TXN_PREFIX = 'a374786e'

/** An address is a public key and a checksum of 4 bytes. */
function getAlgorandKey(address: string): Uint8Array {
  return fromBase32(address).slice(0, 32)
}

/**
 * Reads the fields of a signed transaction. Those that have no name of their own
 * here keep the one that the network uses, so that none goes unseen.
 */
export function decodeAlgorand({ signedTx }: EdgeTransaction): unknown {
  const match = new RegExp(
    `^${ALGORAND_SIG_PREFIX}(.{128})${ALGORAND_TXN_PREFIX}(.*)$`
  ).exec(signedTx.toLowerCase())
  if (match == null) throw new Error('Not a signed transaction')
  const [, signature, txn] = match

  // The signature is for the letters "TX" and then the transaction, which is the
  // end of the signed bytes:
  const { walletAddress } = getClientCaseAddresses('algorand')
  const publicKey = createPublicKey({
    format: 'der',
    key: Buffer.from(
      fromHex(ED25519_DER_PREFIX + toHex(getAlgorandKey(walletAddress)))
    ),
    type: 'spki'
  })
  const isSigned = verifySignature(
    null,
    Buffer.concat([Buffer.from('TX'), fromHex(txn)]),
    publicKey,
    fromHex(signature)
  )

  const { aamt, amt, arcv, gh, note, rcv, snd, type, xaid, ...rest } =
    decodeObj(fromHex(txn)) as { [field: string]: any }
  const [amount, recipient] = type === 'axfer' ? [aamt, arcv] : [amt, rcv]
  return {
    ...rest,
    amount: String(amount),
    assetId: xaid,
    genesisHash: toHex(gh),
    isFromWallet: toHex(snd) === toHex(getAlgorandKey(walletAddress)),
    isSigned,
    note: note == null ? undefined : toHex(note),
    recipient: toHex(recipient),
    type
  }
}

// ---------------------------------------------------------------------
// Filecoin
// ---------------------------------------------------------------------

/** An Ethereum address, made for these tests, and its Filecoin form. */
export const FILECOIN_ETH_RECIPIENT =
  '0x1111111111222222222233333333334444444444'
export const FILECOIN_F4_RECIPIENT =
  'f410fceirceireirceircgmztgmztirceircen3nl2fi'

/** A CID of version 1, for CBOR with a BLAKE2b-256 hash, before the hash. */
const FILECOIN_CID_PREFIX = '0171a0e40220'

interface FilecoinMessage {
  From: string
  GasFeeCap: string
  GasLimit: number
  GasPremium: string
  Method: number
  Nonce: number
  Params: string
  To: string
  Value: string
}

function blake2b256(bytes: Uint8Array): Uint8Array {
  return blake2AsU8a(bytes, 256)
}

function blake2b160(bytes: Uint8Array): Uint8Array {
  // @ts-expect-error The types leave out 160 bits, which the code does support
  return blake2AsU8a(bytes, 160)
}

/** The bytes that an f1 or an f410 address has inside a message, in hex. */
function readFilecoinAddress(address: string): string {
  // An address ends with a checksum of 4 bytes:
  if (address.startsWith('f1')) {
    return '01' + toHex(fromBase32(address.slice(2)).slice(0, -4))
  }
  if (address.startsWith('f410f')) {
    return '040a' + toHex(fromBase32(address.slice(5)).slice(0, -4))
  }
  throw new Error(`Not an f1 or f410 address: ${address}`)
}

/** Encodes the head of a CBOR value: its type and a number. */
function encodeCborHead(type: number, value: number): string {
  const start = type << 5
  const toBytes = (first: number, size: number): string =>
    (start + first).toString(16).padStart(2, '0') +
    value.toString(16).padStart(2 * size, '0')
  if (value < 24) return (start + value).toString(16).padStart(2, '0')
  if (value < 0x100) return toBytes(24, 1)
  if (value < 0x10000) return toBytes(25, 2)
  if (value < 0x100000000) return toBytes(26, 4)
  throw new Error(`Too large for this encoder: ${value}`)
}

function encodeCborNumber(value: number): string {
  return encodeCborHead(0, value)
}

function encodeCborBytes(hex: string): string {
  return encodeCborHead(2, hex.length / 2) + hex
}

/** An amount is a zero byte for its sign, and then the number's own bytes. */
function encodeFilecoinAmount(amount: string): string {
  if (amount === '0') return encodeCborBytes('')
  const hex = BigInt(amount).toString(16)
  return encodeCborBytes(`00${hex.length % 2 === 0 ? '' : '0'}${hex}`)
}

function encodeFilecoinMessage(message: FilecoinMessage): string {
  return [
    encodeCborHead(4, 10), // An array of 10
    encodeCborNumber(0), // The version
    encodeCborBytes(readFilecoinAddress(message.To)),
    encodeCborBytes(readFilecoinAddress(message.From)),
    encodeCborNumber(message.Nonce),
    encodeFilecoinAmount(message.Value),
    encodeCborNumber(message.GasLimit),
    encodeFilecoinAmount(message.GasFeeCap),
    encodeFilecoinAmount(message.GasPremium),
    encodeCborNumber(message.Method),
    encodeCborBytes(toHex(base64.parse(message.Params)))
  ].join('')
}

/** Reads the message and the signature that `broadcastTx` would send. */
export function decodeFilecoin({ otherParams }: EdgeTransaction): unknown {
  const { sigJson, txJson } = otherParams as {
    sigJson: { Data: string; Type: number }
    txJson: FilecoinMessage
  }
  const { From, To, ...rest } = txJson

  const message = fromHex(encodeFilecoinMessage(txJson))
  const cid = FILECOIN_CID_PREFIX + toHex(blake2b256(message))
  const digest = blake2b256(fromHex(cid))

  // The message does not hold the public key. So a node takes the key from the
  // signature, whose last byte says which one it is, and hashes it to an address:
  const signature = base64.parse(sigJson.Data)
  if (signature.length !== 65) throw new Error('Not a signature of 65 bytes')
  const publicKey = recover(
    digest,
    signature.slice(0, 64),
    signature[64] as 0 | 1 | 2 | 3,
    false
  )
  if (publicKey == null) throw new Error('No key has this signature')
  const signer = '01' + toHex(blake2b160(publicKey))
  const { walletAddress } = getFetchCaseAddresses('filecoin')

  return {
    ...rest,
    isFromWallet: From === walletAddress,
    isSigned: signer === readFilecoinAddress(walletAddress),
    recipient: readFilecoinAddress(To),
    signatureType: sigJson.Type
  }
}

// ---------------------------------------------------------------------
// TON
// ---------------------------------------------------------------------

function readTonCell(boc: string): Cell {
  return Cell.fromBoc(Buffer.from(base64.parse(boc)))[0]
}

/**
 * Reads what `tonSend` leaves out of a v5r1 wallet's message: the raw expiry
 * and the comment on the transfer.
 */
export function readTonBody(boc: string): { comment?: string; expiry: string } {
  const slice = readTonCell(boc).beginParse()
  slice.skip(64) // The opcode and the wallet id
  const expiry = slice.loadUint(32).toString(16).padStart(8, '0')

  const actions = slice.loadRef().beginParse()
  actions.loadRef() // The actions before this one
  const { body } = loadMessageRelaxed(actions.loadRef().beginParse())
  const comment = body.beginParse()
  if (comment.remainingBits === 0) return { comment: undefined, expiry }
  if (comment.loadUint(32) !== 0) throw new Error('Not a comment')
  return { comment: comment.loadStringTail(), expiry }
}

/**
 * The hash of the cell that holds a new contract's code and data, which is also
 * the contract's address.
 */
function hashTonStateInit(code: Cell, data: Cell): string {
  const getDepth = (cell: Cell): Buffer => {
    const out = Buffer.alloc(2)
    out.writeUInt16BE(cell.depth())
    return out
  }
  return createHash('sha256')
    .update(
      Buffer.concat([
        // Two references, less than a byte of data, and the bits 00110, which
        // say that there is code and data, with a 1 and zeros to fill the byte:
        Buffer.from([2, 1, 0b00110100]),
        getDepth(code),
        getDepth(data),
        code.hash(),
        data.hash()
      ])
    )
    .digest('hex')
}

/** As `hashTonStateInit`, for the two cells of a fee request. */
export function hashTonInitCells(code: string, data: string): string {
  return hashTonStateInit(readTonCell(code), readTonCell(data))
}

/** Reads a message to the network, which has a signed body inside. */
export function decodeTonMessage(boc: string): unknown {
  const { body, info, init } = loadMessage(readTonCell(boc).beginParse())
  return {
    body: toHex(body.hash()),
    recipient: info.dest?.toString(),
    stateInitHash:
      init?.code == null || init.data == null
        ? undefined
        : hashTonStateInit(init.code, init.data),
    type: info.type
  }
}

/** The hash of a message, or of a signed body as `decodeTonMessage` gives it. */
export function hashTonCell(boc: string): string {
  return toHex(readTonCell(boc).hash())
}
