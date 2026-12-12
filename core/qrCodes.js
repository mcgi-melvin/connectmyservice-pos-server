/**
 * Payment QR codes a shop shows at checkout (GCash, Maya, BPI …), stored in shops.qr_codes as
 * JSON [{ id, provider, label, image }]. image is a file name in UPLOAD_DIR/qr.
 * The browser keeps its own copy of PROVIDERS in core/qrCodes.ts.
 */
const crypto = require("crypto")

const MAX_QR_CODES = 8
const PROVIDERS = ['GCash', 'Maya', 'BPI', 'BDO', 'UnionBank', 'Metrobank', 'Landbank', 'Security Bank', 'RCBC', 'China Bank',
    'PNB', 'GoTyme', 'SeaBank', 'ShopeePay', 'GrabPay', 'QR Ph', 'Other']

const parseQrCodes = (value) => {
    let codes = value
    if( typeof codes === 'string' ) {
        try { codes = JSON.parse(codes) } catch (_) { return [] }
    }
    return Array.isArray(codes) ? codes.filter(c => c && c.id && c.image) : []
}

/** {provider, label} from the settings screen → {value} or {error} */
const validateQrDetails = (body = {}) => {
    const provider = typeof body.provider === 'string' ? body.provider.trim() : ''
    if( !PROVIDERS.includes(provider) ) return { error: "Choose the bank or e-wallet this QR is for" }
    const label = typeof body.label === 'string' ? body.label.trim().replace(/\s+/g, ' ') : ''
    if( label.length > 100 ) return { error: "Account name and number is too long (max 100 characters)" }
    return { value: { provider, label: label || null } }
}

const newQrId = () => crypto.randomBytes(6).toString('hex')

/** What customers see: the shop's codes when QR payment is on, else [] */
const publicQrCodes = (shop) => Number(shop.qr_enabled)
    ? parseQrCodes(shop.qr_codes).map(({ id, provider, label, image }) => ({ id, provider, label, image }))
    : []

module.exports = { MAX_QR_CODES, PROVIDERS, parseQrCodes, validateQrDetails, newQrId, publicQrCodes }
