const {verifyAuth} = require("../middleware/user")
const {resolveShop, requireShopRole} = require("../middleware/shop")
const Shop = require("../model/Shop")
const {query, withTransaction} = require("../core/db")
const {audit} = require("../core/audit")
const {KEY_PATTERN, encrypt, encryptionKey} = require("../core/paymongo")
const {staffLimitError, featureError, planLimit} = require("../core/plans")
const {SHOP_TYPES, byCode, validateDetails} = require("../core/shopTypes")
const {validAccent} = require("../core/branding")
const {saveLogo, removeLogo, saveQr, removeQr} = require("../core/productImages")
const {validateHours} = require("../core/hours")
const {validateZones, cleanMessenger, cleanViber} = require("../core/shopOnline")
const {MAX_QR_CODES, parseQrCodes, validateQrDetails, newQrId} = require("../core/qrCodes")

/** Saves a shop's QR list; turns QR payment off when the last one goes */
const writeQrCodes = async (shop_id, codes) => await query(
    `UPDATE shops SET qr_codes = ?, qr_enabled = IF(? = 0, 0, qr_enabled) WHERE ID = ?`,
    [codes.length ? JSON.stringify(codes) : null, codes.length, shop_id]
)
const {slugify} = require("../core/helper")
const {slugProblem, moveShopSlug} = require("../core/slugs")

const MAX_SHOPS_PER_USER = 20

const STAFF_ROLES = ['manager', 'cashier']

const listMembers = async (shop_id) => await query(
    `SELECT users.ID AS user_id, users.username, users.email, users.first_name, users.last_name, shop_members.role, shop_members.date_created
     FROM shop_members INNER JOIN users ON shop_members.user_id = users.ID
     WHERE shop_members.shop_id = ?
     ORDER BY FIELD(shop_members.role, 'owner', 'manager', 'cashier'), users.first_name ASC`,
    [shop_id]
) || []

const usernameOf = async (user_id) => ((await query(`SELECT username FROM users WHERE ID = ?`, [user_id]) || [])[0] || {}).username || 'a staff member'

const cleanName = (value) => typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : ''

/** Optional short text (address, phone …): {value} trimmed (null when blank) or {error} */
const optionalText = (raw, label, max) => {
    if( raw === undefined || raw === null ) return {value: null}
    if( typeof raw !== 'string' ) return {error: `Invalid ${label}`}
    const value = raw.trim()
    if( value.length > max ) return {error: `${label} is too long (max ${max} characters)`}
    return {value: value || null}
}

module.exports = [
    {
        /** The kinds of shop and the onboarding fields each one asks for */
        method: "get",
        path: "/shop-types",
        callback: async (req, res) => res.json(SHOP_TYPES),
        middlewares: [verifyAuth]
    },
    {
        method: "get",
        path: "/shops",
        callback: async (req, res) => {
            res.json( await new Shop().forUser(req.user.ID) )
        },
        middlewares: [verifyAuth]
    },
    {
        method: "post",
        path: "/shops",
        callback: async (req, res) => {
            const body = req.body || {}
            const name = cleanName(body.name)
            if( name.length < 2 || name.length > 100 )
                return res.status(400).json({message: "Shop name must be 2 to 100 characters"})

            // Onboarding: what kind of shop it is, plus the details that kind asks for
            const {details, error} = validateDetails(body.business_type, body.business_details)
            if( error ) return res.status(400).json({message: error})
            const address = optionalText(body.address, 'Address', 255)
            if( address.error ) return res.status(400).json({message: address.error})
            const phone = optionalText(body.phone, 'Phone', 40)
            if( phone.error ) return res.status(400).json({message: phone.error})

            const model = new Shop()
            const owned = await query(`SELECT COUNT(*) AS n FROM shops WHERE owner_id = ?`, [req.user.ID])
            if( owned && owned[0].n >= MAX_SHOPS_PER_USER )
                return res.status(400).json({message: `You can own up to ${MAX_SHOPS_PER_USER} shops`})

            const shop = await model.create(name, req.user.ID, {
                business_type: body.business_type,
                business_details: details,
                address: address.value,
                phone: phone.value,
            })
            if( !shop ) return res.status(500).json({message: "Could not create the shop"})

            // Starter categories for that kind of shop, so the product screen isn't empty
            if( body.starter_categories === true ) {
                for( const category of byCode(body.business_type).starter_categories )
                    await query(`INSERT INTO product_categories (shop_id, name) VALUES (?, ?)`, [shop.ID, category])
            }

            res.status(201).json({message: "Shop created", shop})
        },
        middlewares: [verifyAuth]
    },
    {
        method: "get",
        path: "/shop",
        callback: async (req, res) => {
            res.json(req.shop)
        },
        middlewares: [verifyAuth, resolveShop]
    },
    {
        /**
         * Shop settings (owner only). Any of: name, address, phone, receipt_footer, vat_registered, tin, accent, business_type, business_details …
         */
        method: "put",
        path: "/shop",
        callback: async (req, res) => {
            const body = req.body || {}
            const updates = {}

            if( body.name !== undefined ) {
                const name = cleanName(body.name)
                if( name.length < 2 || name.length > 100 )
                    return res.status(400).json({message: "Shop name must be 2 to 100 characters"})
                updates.name = name
            }
            for( const [field, max] of [['address', 255], ['phone', 40], ['receipt_footer', 255]] ) {
                if( body[field] === undefined ) continue
                if( body[field] !== null && typeof body[field] !== 'string' ) return res.status(400).json({message: `Invalid ${field}`})
                const value = (body[field] || '').trim()
                if( value.length > max ) return res.status(400).json({message: `${field.replace('_', ' ')} is too long (max ${max} characters)`})
                updates[field] = value || null
            }
            if( body.opening_hours !== undefined ) {
                if( body.opening_hours !== null && typeof body.opening_hours !== 'string' ) return res.status(400).json({message: "Invalid opening hours"})
                const value = (body.opening_hours || '').trim()
                if( value.length > 255 ) return res.status(400).json({message: "Opening hours is too long (max 255 characters)"})
                updates.opening_hours = value || null
            }
            if( body.hours !== undefined ) {
                const {hours, error} = validateHours(body.hours)
                if( error ) return res.status(400).json({message: error})
                updates.hours = hours ? JSON.stringify(hours) : null
            }
            if( body.delivery_zones !== undefined ) {
                const {zones, error} = validateZones(body.delivery_zones)
                if( error ) return res.status(400).json({message: error})
                updates.delivery_zones = zones ? JSON.stringify(zones) : null
            }
            if( body.prep_minutes !== undefined ) {
                const value = Number(body.prep_minutes)
                if( !Number.isInteger(value) || value < 0 || value > 240 ) return res.status(400).json({message: "Preparation time must be 0 to 240 minutes"})
                updates.prep_minutes = value
            }
            if( body.messenger !== undefined ) {
                const {value, error} = cleanMessenger(body.messenger)
                if( error ) return res.status(400).json({message: error})
                updates.messenger = value
            }
            if( body.viber !== undefined ) {
                const {value, error} = cleanViber(body.viber)
                if( error ) return res.status(400).json({message: error})
                updates.viber = value
            }
            if( body.notify_email !== undefined ) {
                const value = typeof body.notify_email === 'string' ? body.notify_email.trim() : ''
                if( value && (value.length > 100 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) ) return res.status(400).json({message: "Enter a valid notification email or leave it blank"})
                updates.notify_email = value || null
            }
            if( body.accent !== undefined ) {
                if( body.accent !== null && body.accent !== '' && !validAccent(body.accent) ) return res.status(400).json({message: "Choose one of the listed colors"})
                updates.accent = body.accent && body.accent !== 'teal' ? body.accent : null
            }
            if( body.tin !== undefined ) {
                const value = typeof body.tin === 'string' ? body.tin.trim() : ''
                if( value && !/^[0-9][0-9 -]{7,18}[0-9]$/.test(value) ) return res.status(400).json({message: "Enter the TIN as digits, e.g. 123-456-789-000"})
                updates.tin = value || null
            }
            for( const field of ['online_enabled', 'pickup_enabled', 'delivery_enabled', 'hide_out_of_stock', 'vat_registered', 'order_ahead', 'qr_enabled'] ) {
                if( body[field] === undefined ) continue
                updates[field] = body[field] === true || body[field] === 1 || body[field] === '1' ? 1 : 0
            }
            for( const field of ['delivery_fee', 'min_order'] ) {
                if( body[field] === undefined ) continue
                const value = Number(body[field] === null || body[field] === '' ? 0 : body[field])
                if( !Number.isFinite(value) || value < 0 || value > 1000000 ) return res.status(400).json({message: `Invalid ${field.replace('_', ' ')}`})
                updates[field] = Math.round(value * 100) / 100
            }
            if( body.business_type !== undefined || body.business_details !== undefined ) {
                const type = body.business_type !== undefined ? body.business_type : req.shop.business_type
                const {details, error} = validateDetails(type, body.business_details !== undefined ? body.business_details : req.shop.business_details)
                if( error ) return res.status(400).json({message: error})
                updates.business_type = type
                updates.business_details = JSON.stringify(details)
            }
            if( updates.qr_enabled === 1 && !parseQrCodes(req.shop.qr_codes).length ) return res.status(400).json({message: "Add at least one QR code first"})
            if( updates.pickup_enabled === 0 && updates.delivery_enabled === 0 )
                return res.status(400).json({message: "Turn on pickup, delivery, or both"})
            if( updates.online_enabled === 1 ) {
                const blocked = await featureError(req.shop.ID, 'online_orders')
                if( blocked ) return planLimit(res, blocked)
            }
            if( !Object.keys(updates).length ) return res.status(400).json({message: "Nothing to update"})

            const fields = Object.keys(updates)
            const result = await query(`UPDATE shops SET ${fields.map(f => `${f} = ?`).join(', ')} WHERE ID = ?`, [...fields.map(f => updates[f]), req.shop.ID])
            if( !result ) return res.status(500).json({message: "Could not save the shop settings"})
            audit(req, 'shop.settings', 'shop', req.shop.ID, `Changed shop settings: ${fields.map(f => f.replace(/_/g, ' ')).join(', ')}`)

            res.json({message: "Shop settings saved", shop: await new Shop().membership(req.shop.ID, req.user.ID)})
        },
        middlewares: [verifyAuth, resolveShop, requireShopRole('owner')]
    },
    {
        /**
         * Change the shop link /s/<slug> (owner only): { slug }. The value is cleaned like a shop name
         * ("Mel's Café" -> "mels-cafe"). The old link stays reserved for this shop and redirects to the new one.
         */
        method: "put",
        path: "/shop/slug",
        callback: async (req, res) => {
            const raw = req.body && req.body.slug
            if( typeof raw !== 'string' ) return res.status(400).json({message: "Enter a shop link"})
            const slug = slugify(raw)
            if( slug === req.shop.slug ) return res.status(400).json({message: "That's already your shop link"})
            const problem = slugProblem(slug)
            if( problem ) return res.status(400).json({message: problem})

            try {
                await withTransaction((q) => moveShopSlug(q, req.shop.ID, req.shop.slug, slug))
            } catch (e) {
                if( e && e.status ) return res.status(e.status).json({message: e.message})
                // Another shop took it between our check and the save (UNIQUE key), or the locks collided
                if( e && ['ER_DUP_ENTRY', 'ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT'].includes(e.code) )
                    return res.status(409).json({message: `"${slug}" was just taken by another shop. Try another one.`})
                console.log(e)
                return res.status(500).json({message: "Could not change the shop link"})
            }
            audit(req, 'shop.settings', 'shop', req.shop.ID, `Changed the shop link from ${req.shop.slug} to ${slug}`)

            res.json({message: "Shop link changed", shop: await new Shop().membership(req.shop.ID, req.user.ID)})
        },
        middlewares: [verifyAuth, resolveShop, requireShopRole('owner')]
    },
    {
        /** Set or replace the shop logo (owner only): { image: "<base64 or data: URL>" } (JPG, PNG or WebP, under 1 MB) */
        method: "put",
        path: "/shop/logo",
        callback: async (req, res) => {
            const saved = await saveLogo(req.body && req.body.image)
            if( saved.error ) return res.status(400).json({message: saved.error})
            const result = await query(`UPDATE shops SET logo = ? WHERE ID = ?`, [saved.file, req.shop.ID])
            if( !result ) {
                await removeLogo(saved.file)
                return res.status(500).json({message: "Could not save the logo"})
            }
            await removeLogo(req.shop.logo)
            audit(req, 'shop.settings', 'shop', req.shop.ID, `${req.shop.logo ? 'Changed' : 'Added'} the shop logo`)
            res.json({message: "Logo saved", shop: await new Shop().membership(req.shop.ID, req.user.ID)})
        },
        middlewares: [verifyAuth, resolveShop, requireShopRole('owner')]
    },
    {
        method: "delete",
        path: "/shop/logo",
        callback: async (req, res) => {
            if( req.shop.logo ) {
                const result = await query(`UPDATE shops SET logo = NULL WHERE ID = ?`, [req.shop.ID])
                if( !result ) return res.status(500).json({message: "Could not remove the logo"})
                await removeLogo(req.shop.logo)
                audit(req, 'shop.settings', 'shop', req.shop.ID, `Removed the shop logo`)
            }
            res.json({message: "Logo removed", shop: await new Shop().membership(req.shop.ID, req.user.ID)})
        },
        middlewares: [verifyAuth, resolveShop, requireShopRole('owner')]
    },
    {
        /** Add a payment QR code (owner only): { image, provider, label } */
        method: "post",
        path: "/shop/qr-codes",
        callback: async (req, res) => {
            const body = req.body || {}
            const codes = parseQrCodes(req.shop.qr_codes)
            if( codes.length >= MAX_QR_CODES ) return res.status(400).json({message: `You can add up to ${MAX_QR_CODES} QR codes`})
            const details = validateQrDetails(body)
            if( details.error ) return res.status(400).json({message: details.error})
            const saved = await saveQr(body.image)
            if( saved.error ) return res.status(400).json({message: saved.error})
            const result = await writeQrCodes(req.shop.ID, [...codes, { id: newQrId(), ...details.value, image: saved.file }])
            if( !result ) {
                await removeQr(saved.file)
                return res.status(500).json({message: "Could not save the QR code"})
            }
            audit(req, 'shop.payments', 'shop', req.shop.ID, `Added a ${details.value.provider} payment QR code`)
            res.status(201).json({message: `${details.value.provider} QR code added`, shop: await new Shop().membership(req.shop.ID, req.user.ID)})
        },
        middlewares: [verifyAuth, resolveShop, requireShopRole('owner')]
    },
    {
        /** Change a QR code's provider and account details, and optionally its picture: { provider, label, image? } */
        method: "put",
        path: "/shop/qr-codes/:id",
        callback: async (req, res) => {
            const body = req.body || {}
            const codes = parseQrCodes(req.shop.qr_codes)
            const code = codes.find(c => c.id === req.params.id)
            if( !code ) return res.status(404).json({message: "QR code not found"})
            const details = validateQrDetails(body)
            if( details.error ) return res.status(400).json({message: details.error})
            let image = code.image
            if( body.image ) {
                const saved = await saveQr(body.image)
                if( saved.error ) return res.status(400).json({message: saved.error})
                image = saved.file
            }
            const result = await writeQrCodes(req.shop.ID, codes.map(c => c.id === code.id ? { ...c, ...details.value, image } : c))
            if( !result ) {
                if( image !== code.image ) await removeQr(image)
                return res.status(500).json({message: "Could not save the QR code"})
            }
            if( image !== code.image ) await removeQr(code.image)
            audit(req, 'shop.payments', 'shop', req.shop.ID, `Changed the ${details.value.provider} payment QR code`)
            res.json({message: "QR code saved", shop: await new Shop().membership(req.shop.ID, req.user.ID)})
        },
        middlewares: [verifyAuth, resolveShop, requireShopRole('owner')]
    },
    {
        /** Remove a QR code; QR payment turns off when none are left */
        method: "delete",
        path: "/shop/qr-codes/:id",
        callback: async (req, res) => {
            const codes = parseQrCodes(req.shop.qr_codes)
            const code = codes.find(c => c.id === req.params.id)
            if( code ) {
                const result = await writeQrCodes(req.shop.ID, codes.filter(c => c.id !== code.id))
                if( !result ) return res.status(500).json({message: "Could not remove the QR code"})
                await removeQr(code.image)
                audit(req, 'shop.payments', 'shop', req.shop.ID, `Removed the ${code.provider} payment QR code`)
            }
            res.json({message: "QR code removed", shop: await new Shop().membership(req.shop.ID, req.user.ID)})
        },
        middlewares: [verifyAuth, resolveShop, requireShopRole('owner')]
    },
    {
        /**
         * Online payments (owner only): { payments_enabled, secret_key, remove_key }.
         * The PayMongo secret key is stored encrypted and never sent back to the browser.
         */
        method: "put",
        path: "/shop/payments",
        callback: async (req, res) => {
            const body = req.body || {}
            const updates = {}
            if( body.remove_key === true ) {
                updates.paymongo_secret_enc = null
                updates.paymongo_mode = null
                updates.payments_enabled = 0
            } else if( typeof body.secret_key === 'string' && body.secret_key.trim() ) {
                const key = body.secret_key.trim()
                if( !KEY_PATTERN.test(key) ) return res.status(400).json({message: "That doesn't look like a PayMongo secret key (it starts with sk_test_ or sk_live_)"})
                if( !encryptionKey() ) return res.status(500).json({message: "The server needs APP_SECRET set in its .env before payment keys can be saved"})
                updates.paymongo_secret_enc = encrypt(key)
                updates.paymongo_mode = key.startsWith('sk_live_') ? 'live' : 'test'
            }
            if( body.payments_enabled !== undefined && body.remove_key !== true ) {
                const on = body.payments_enabled === true || body.payments_enabled === 1 || body.payments_enabled === '1'
                if( on && !updates.paymongo_secret_enc && !req.shop.paymongo_connected )
                    return res.status(400).json({message: "Add your PayMongo secret key first"})
                if( on ) {
                    const blocked = await featureError(req.shop.ID, 'online_payments')
                    if( blocked ) return planLimit(res, blocked)
                }
                updates.payments_enabled = on ? 1 : 0
            }
            if( !Object.keys(updates).length ) return res.status(400).json({message: "Nothing to update"})

            const fields = Object.keys(updates)
            const result = await query(`UPDATE shops SET ${fields.map(f => `${f} = ?`).join(', ')} WHERE ID = ?`, [...fields.map(f => updates[f]), req.shop.ID])
            if( !result ) return res.status(500).json({message: "Could not save payment settings"})

            const summary = body.remove_key === true ? 'Removed the PayMongo key and turned off online payments'
                : [updates.paymongo_mode && `Saved a PayMongo ${updates.paymongo_mode} key`,
                   updates.payments_enabled !== undefined && `Online payments ${updates.payments_enabled ? 'on' : 'off'}`].filter(Boolean).join('; ')
            audit(req, 'shop.payments', 'shop', req.shop.ID, summary)
            res.json({message: "Payment settings saved", shop: await new Shop().membership(req.shop.ID, req.user.ID)})
        },
        middlewares: [verifyAuth, resolveShop, requireShopRole('owner')]
    },
    {
        method: "get",
        path: "/shop/members",
        callback: async (req, res) => res.json(await listMembers(req.shop.ID)),
        middlewares: [verifyAuth, resolveShop, requireShopRole('owner', 'manager')]
    },
    {
        /**
         * Add an existing user (by username or email) to the shop as manager or cashier
         */
        method: "post",
        path: "/shop/members",
        callback: async (req, res) => {
            const login = typeof req.body.user === 'string' ? req.body.user.trim() : ''
            const role = req.body.role
            if( !login ) return res.status(400).json({message: "Enter a username or email"})
            if( !STAFF_ROLES.includes(role) ) return res.status(400).json({message: "Role must be manager or cashier"})

            const user = (await query(`SELECT ID, username FROM users WHERE username = ? OR email = ? LIMIT 1`, [login, login]) || [])[0]
            // Generic message so this can't be used to check which accounts exist
            if( !user ) return res.status(404).json({message: "No account matches that username or email. Ask them to sign up first."})

            const already = await query(`SELECT 1 FROM shop_members WHERE shop_id = ? AND user_id = ?`, [req.shop.ID, user.ID])
            if( already && already.length ) return res.status(400).json({message: "That person is already in this shop"})

            const limit = await staffLimitError(req.shop.ID)
            if( limit ) return planLimit(res, limit)

            const result = await query(`INSERT INTO shop_members (shop_id, user_id, role) VALUES (?, ?, ?)`, [req.shop.ID, user.ID, role])
            if( !result ) return res.status(500).json({message: "Could not add the staff member"})
            audit(req, 'staff.added', 'user', user.ID, `Added ${user.username} as ${role}`)
            res.status(201).json({message: "Staff member added", members: await listMembers(req.shop.ID)})
        },
        middlewares: [verifyAuth, resolveShop, requireShopRole('owner')]
    },
    {
        method: "put",
        path: "/shop/members/:userId",
        callback: async (req, res) => {
            const role = req.body.role
            if( !STAFF_ROLES.includes(role) ) return res.status(400).json({message: "Role must be manager or cashier"})
            // The owner row can't be changed here
            const result = await query(`UPDATE shop_members SET role = ? WHERE shop_id = ? AND user_id = ? AND role <> 'owner'`, [role, req.shop.ID, req.params.userId])
            if( !result ) return res.status(500).json({message: "Could not change the role"})
            if( !result.affectedRows ) return res.status(404).json({message: "Staff member not found"})
            audit(req, 'staff.role', 'user', req.params.userId, `Changed ${await usernameOf(req.params.userId)} to ${role}`)
            res.json({message: "Role updated", members: await listMembers(req.shop.ID)})
        },
        middlewares: [verifyAuth, resolveShop, requireShopRole('owner')]
    },
    {
        method: "delete",
        path: "/shop/members/:userId",
        callback: async (req, res) => {
            const username = await usernameOf(req.params.userId)
            const result = await query(`DELETE FROM shop_members WHERE shop_id = ? AND user_id = ? AND role <> 'owner'`, [req.shop.ID, req.params.userId])
            if( !result ) return res.status(500).json({message: "Could not remove the staff member"})
            if( !result.affectedRows ) return res.status(404).json({message: "Staff member not found"})
            audit(req, 'staff.removed', 'user', req.params.userId, `Removed ${username} from the shop`)
            res.json({message: "Staff member removed", members: await listMembers(req.shop.ID)})
        },
        middlewares: [verifyAuth, resolveShop, requireShopRole('owner')]
    }
]
