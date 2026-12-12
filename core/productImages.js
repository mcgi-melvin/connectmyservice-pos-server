/**
 * Product photos are stored as files in UPLOAD_DIR/products (default: server/uploads/products)
 * and served by app.js at /uploads/products/<file>. Each upload gets a new random file name,
 * so browsers can cache them forever. products.image holds the file name.
 */
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const UPLOAD_DIR = path.resolve(process.env.UPLOAD_DIR || path.join(__dirname, '..', 'uploads'))
const PRODUCT_DIR = path.join(UPLOAD_DIR, 'products')
/** Shop logos live next to product photos, under UPLOAD_DIR/logos, with the same rules */
const LOGO_DIR = path.join(UPLOAD_DIR, 'logos')
/** Payment QR codes (GCash, Maya, banks) customers scan to pay, served publicly at /uploads/qr */
const QR_DIR = path.join(UPLOAD_DIR, 'qr')
/** Payment screenshots from customers: never served statically, only to the shop's staff (api/order.js) */
const PROOF_DIR = path.join(UPLOAD_DIR, 'payment-proofs')
// The app sends photos already shrunk to ~20–60 KB; this only stops oversized files sent some other way
const MAX_IMAGE_BYTES = 1024 * 1024
const FILE_NAME = /^[a-f0-9]{32}\.(jpg|png|webp)$/

/** Detects the type from the file's first bytes; anything other than JPEG, PNG or WebP is refused */
const imageType = (buffer) => {
    if( buffer.length > 12 && buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF ) return 'jpg'
    if( buffer.length > 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])) ) return 'png'
    if( buffer.length > 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP' ) return 'webp'
    return null
}

/**
 * Saves a photo sent as base64 (a data: URL is fine). Returns { file } or { error }.
 */
const saveImage = async (data, dir) => {
    if( typeof data !== 'string' || !data ) return { error: "No photo received" }
    const buffer = Buffer.from(data.replace(/^data:[^,]*,/, ''), 'base64')
    if( !buffer.length ) return { error: "No photo received" }
    if( buffer.length > MAX_IMAGE_BYTES ) return { error: "Photo must be under 1 MB" }
    const type = imageType(buffer)
    if( !type ) return { error: "Use a JPG, PNG or WebP photo" }

    const file = `${crypto.randomBytes(16).toString('hex')}.${type}`
    await fs.promises.mkdir(dir, { recursive: true })
    await fs.promises.writeFile(path.join(dir, file), buffer)
    return { file }
}
const saveProductImage = (data) => saveImage(data, PRODUCT_DIR)
const saveLogo = (data) => saveImage(data, LOGO_DIR)
const saveQr = (data) => saveImage(data, QR_DIR)
const saveProof = (data) => saveImage(data, PROOF_DIR)

/** Deletes a stored photo; unknown or already-missing files are ignored */
const removeImage = async (file, dir) => {
    if( !file || !FILE_NAME.test(file) ) return
    await fs.promises.unlink(path.join(dir, file)).catch(() => {})
}
const removeProductImage = (file) => removeImage(file, PRODUCT_DIR)
const removeLogo = (file) => removeImage(file, LOGO_DIR)
const removeQr = (file) => removeImage(file, QR_DIR)
const removeProof = (file) => removeImage(file, PROOF_DIR)
/** Full path of a stored payment screenshot, or null for an unexpected name */
const proofPath = (file) => file && FILE_NAME.test(file) ? path.join(PROOF_DIR, file) : null

module.exports = {PRODUCT_DIR, LOGO_DIR, QR_DIR, saveProductImage, removeProductImage, saveLogo, removeLogo, saveQr, removeQr, saveProof, removeProof, proofPath}
