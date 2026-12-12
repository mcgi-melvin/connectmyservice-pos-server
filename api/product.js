const xlsx = require("node-xlsx").default
const {verifyAuth} = require("../middleware/user")
const {resolveShop, requireShopRole} = require("../middleware/shop")
const {query, withTransaction} = require("../core/db")
const {changeStock, MAX_STOCK} = require("../core/stock")
const {audit} = require("../core/audit")
const {planForShop, usage, productLimitError, planLimit} = require("../core/plans")
const {BASE_UNITS, money, roundQty, validateUnits, saveUnits, upsertUnit} = require("../core/units")
const {saveProductImage, removeProductImage} = require("../core/productImages")
const Product = require("../model/Product")
const ProductCategory = require("../model/ProductCategory")

const MANAGE = [verifyAuth, resolveShop, requireShopRole('owner', 'manager')]
const MAX_IMPORT_ROWS = 5000
const MAX_IMPORT_BYTES = 4 * 1024 * 1024
const ADJUST_REASONS = ['restock', 'return', 'damaged', 'adjustment']

const wholeNumber = (value, min, max) => {
    const n = Number(value)
    return Number.isInteger(n) && n >= min && n <= max ? n : null
}

/** A stock amount: whole numbers, or up to 3 decimals for products sold by weight/volume */
const stockAmount = (value, min, max, decimals) => {
    if( value === null || value === '' || typeof value === 'boolean' ) return null
    const n = Number(value)
    if( !decimals ) return wholeNumber(n, min, max)
    return Number.isFinite(n) && n >= min && n <= max && roundQty(n) === n ? n : null
}

/** Optional cost per base unit: undefined (not sent), null (cleared) or a number */
const readCost = (value) => {
    if( value === undefined ) return undefined
    if( value === null || value === '' ) return null
    const n = Number(value)
    return Number.isFinite(n) && n >= 0 && n <= 10000000 ? money(n) : false
}

/** True when another product or another product's unit already uses this barcode */
const barcodeTaken = async (shop_id, barcode, product_id = '') => !!(await query(
    `SELECT 1 FROM products WHERE shop_id = ? AND barcode = ? AND ID <> ?
     UNION ALL SELECT 1 FROM product_units WHERE shop_id = ? AND barcode = ? AND archived = 0
     LIMIT 1`,
    [shop_id, barcode, product_id, shop_id, barcode]
) || []).length

/**
 * Units from a request body. New format: units: [{ name, units_per, price, barcode, is_default }].
 * Older clients send price / price_per_pack (+ pack_size); those become Piece / Pack units.
 */
const unitsFromBody = (body) => {
    if( Array.isArray(body.units) ) return body.units
    const units = []
    const set = (v) => v !== undefined && v !== null && v !== ''
    if( set(body.price) ) units.push({ name: 'Piece', units_per: 1, price: body.price, is_default: true })
    if( set(body.price_per_pack) ) units.push({ name: 'Pack', units_per: body.pack_size || 1, price: body.price_per_pack })
    return units
}

/** "Pack:12:280|Box:144:3000" ⇄ [{ name, units_per, price }] for spreadsheets */
const parseUnitsCell = (text) => {
    const out = []
    for( const part of String(text).split('|').map(p => p.trim()).filter(Boolean) ) {
        const bits = part.split(':').map(b => b.trim())
        if( bits.length !== 3 || !bits[0] ) return null
        const units_per = Number(bits[1]), price = Number(bits[2])
        if( !Number.isFinite(units_per) || units_per <= 0 || !Number.isFinite(price) || price < 0 ) return null
        out.push({ name: bits[0], units_per, price })
    }
    return out
}

/** Sets a tracked product's count, recording the difference as a stock movement */
const setStockCount = async (shop_id, product_id, count, reason, user_id, note = null) => withTransaction(async (q) => {
    const row = (await q(`SELECT stock FROM products WHERE ID = ? AND shop_id = ? FOR UPDATE`, [product_id, shop_id]))[0]
    if( !row ) return null
    return changeStock(q, { shop_id, product_id, delta: count - Number(row.stock), reason, note, user_id })
})

const cleanText = (value, max) => {
    if( typeof value === 'number' ) value = String(value)
    if( typeof value !== 'string' ) return ''
    const text = value.trim().replace(/\s+/g, ' ')
    return text.length > max ? null : text
}

/**
 * Validates an optional category for this shop.
 * Returns { id } (id may be null to clear it) or { error }.
 */
const resolveCategory = async ( shop_id, value ) => {
    if( value === undefined || value === null || value === '' ) return { id: null }
    const category = await new ProductCategory().get({ ID: String(value), shop_id })
    if( !category ) return { error: "Category not found" }
    return { id: category.ID }
}

/** Reads base_unit / allow_decimal / cost from a body. Returns { updates } or { error } */
const readUnitFields = (body) => {
    const updates = {}
    if( body.base_unit !== undefined ) {
        if( !BASE_UNITS.includes(body.base_unit) ) return { error: `Stock unit must be one of ${BASE_UNITS.join(', ')}` }
        updates.base_unit = body.base_unit
    }
    if( body.allow_decimal !== undefined ) updates.allow_decimal = body.allow_decimal === true || body.allow_decimal === 1 || body.allow_decimal === '1' ? 1 : 0
    const cost = readCost(body.cost)
    if( cost === false ) return { error: "Cost must be 0 or more" }
    if( cost !== undefined ) updates.cost = cost
    return { updates }
}

const MAX_DESCRIPTION = 1000
const MAX_CALORIES = 10000

/** Optional description: undefined (not sent), null (cleared), false (too long) or text. Line breaks are kept. */
const readDescription = (value) => {
    if( value === undefined ) return undefined
    if( value === null ) return null
    if( typeof value !== 'string' ) return false
    const text = value.replace(/\r\n?/g, '\n')
        .split('\n').map(line => line.replace(/[ \t]+/g, ' ').trim()).join('\n')
        .replace(/\n{3,}/g, '\n\n').trim()
    if( text.length > MAX_DESCRIPTION ) return false
    return text || null
}

/** Optional calories (kcal): undefined (not sent), null (cleared), false (invalid) or a whole number */
const readCalories = (value) => {
    if( value === undefined ) return undefined
    if( value === null || value === '' ) return null
    const n = wholeNumber(value, 0, MAX_CALORIES)
    return n === null ? false : n
}

/** Reads description / calories from a body. Returns { updates } or { error } */
const readInfoFields = (body) => {
    const updates = {}
    const description = readDescription(body.description)
    if( description === false ) return { error: `Description is too long (max ${MAX_DESCRIPTION} characters)` }
    if( description !== undefined ) updates.description = description
    const calories = readCalories(body.calories)
    if( calories === false ) return { error: `Calories must be a whole number from 0 to ${MAX_CALORIES}` }
    if( calories !== undefined ) updates.calories = calories
    return { updates }
}

module.exports = [
    {
        method: 'get',
        path: '/products',
        callback: async (req, res) => {
            const includeArchived = req.query.include_archived === '1' && ['owner', 'manager'].includes(req.shop.role)
            res.json( await new Product().getAll(req.shop.ID, { includeArchived }) )
        },
        middlewares: [verifyAuth, resolveShop]
    },
    {
        method: "post",
        path: "/product",
        callback: async (req, res) => {
            const
                barcode = cleanText(req.body.barcode, 100),
                name = cleanText(req.body.name, 100)

            // Barcode is optional: coffee shops, eateries etc. sell items that have none
            if( barcode === null ) return res.status(400).json({ message: "Barcode is too long (max 100 characters)" })
            if( !name ) return res.status(400).json({ message: "Name is required (max 100 characters)" })

            const category = await resolveCategory(req.shop.ID, req.body.category_id)
            if( category.error ) return res.status(400).json({ message: category.error })
            const fields = readUnitFields(req.body)
            if( fields.error ) return res.status(400).json({ message: fields.error })
            const info = readInfoFields(req.body)
            if( info.error ) return res.status(400).json({ message: info.error })
            Object.assign(fields.updates, info.updates)

            const model = new Product()
            if( barcode && await barcodeTaken(req.shop.ID, barcode) )
                return res.status(400).json({ message: "A product with this barcode already exists in this shop" })

            const units = await validateUnits(req.shop.ID, { ID: null, base_unit: fields.updates.base_unit || 'pc' }, unitsFromBody(req.body))
            if( units.error ) return res.status(400).json({ message: units.error })

            const limit = await productLimitError(req.shop.ID)
            if( limit ) return planLimit(res, limit)

            model.loadModel({ barcode: barcode || null, name })
            model.category_id = category.id
            model.shop_id = req.shop.ID
            model.user_id = req.user.ID
            const created = await model.save()
            if( !created || !created.length ) return res.status(400).json({ message: "Product could not be saved" })

            const keys = Object.keys(fields.updates)
            if( keys.length ) await query(`UPDATE products SET ${keys.map(k => `${k}=?`).join(', ')} WHERE ID=?`, [...keys.map(k => fields.updates[k]), created[0].ID])
            if( units.units.length ) await saveUnits(req.shop.ID, created[0].ID, units.units, req.user.ID)
            audit(req, 'product.created', 'product', created[0].ID, `Added product ${name}${barcode ? ` (${barcode})` : ''}`)

            res.status(201).json({ message: "Product created", product_id: created[0].ID, products: await model.getAll(req.shop.ID) })
        },
        middlewares: MANAGE
    },
    {
        method: "put",
        path: "/product/:id/details",
        callback: async (req, res) => {
            const model = new Product()
            const product = await model.get({ ID: req.params.id, shop_id: req.shop.ID })
            if( !product ) return res.status(404).json({ message: "Product not found" })

            // Only editable fields are accepted; the shop and owner never come from the client
            const updates = {}
            if( req.body.name !== undefined ) {
                const name = cleanText(req.body.name, 100)
                if( !name ) return res.status(400).json({ message: "Invalid name" })
                updates.name = name
            }
            if( req.body.barcode !== undefined ) {
                // Sending an empty barcode (or null) removes it
                const barcode = req.body.barcode === null ? '' : cleanText(req.body.barcode, 100)
                if( barcode === null ) return res.status(400).json({ message: "Barcode is too long (max 100 characters)" })
                updates.barcode = barcode || null
            }
            if( req.body.category_id !== undefined ) {
                const category = await resolveCategory(req.shop.ID, req.body.category_id)
                if( category.error ) return res.status(400).json({ message: category.error })
                updates.category_id = category.id
            }
            if( req.body.track_stock !== undefined ) updates.track_stock = req.body.track_stock === true || req.body.track_stock === 1 || req.body.track_stock === '1' ? 1 : 0
            const fields = readUnitFields(req.body)
            if( fields.error ) return res.status(400).json({ message: fields.error })
            Object.assign(updates, fields.updates)
            const info = readInfoFields(req.body)
            if( info.error ) return res.status(400).json({ message: info.error })
            Object.assign(updates, info.updates)
            const base_unit = updates.base_unit || product.base_unit
            const decimals = !!Number(updates.allow_decimal !== undefined ? updates.allow_decimal : product.allow_decimal) || base_unit !== 'pc'
            if( base_unit === 'pc' && product.base_unit !== 'pc' ) {
                const fractional = (await query(`SELECT name FROM product_units WHERE product_id = ? AND archived = 0 AND units_per <> FLOOR(units_per) LIMIT 1`, [product.ID]) || [])[0]
                if( fractional ) return res.status(400).json({ message: `${fractional.name} sells part of a unit. Change it before switching to pieces.` })
            }
            if( req.body.low_stock_threshold !== undefined ) {
                const n = stockAmount(req.body.low_stock_threshold, 0, 100000, decimals)
                if( n === null ) return res.status(400).json({ message: "Low-stock alert must be a number from 0" })
                updates.low_stock_threshold = n
            }
            // A starting count is only accepted when tracking is being switched on
            let startingStock = null
            if( req.body.stock !== undefined && req.body.stock !== null && req.body.stock !== '' && updates.track_stock === 1 && !Number(product.track_stock) ) {
                startingStock = stockAmount(req.body.stock, 0, MAX_STOCK, decimals)
                if( startingStock === null ) return res.status(400).json({ message: decimals ? "Stock must be a number from 0" : "Stock must be a whole number from 0" })
            }
            if( !Object.keys(updates).length ) return res.status(400).json({ message: "Nothing to update" })

            if( updates.barcode && updates.barcode !== product.barcode && await barcodeTaken(req.shop.ID, updates.barcode, product.ID) )
                return res.status(400).json({ message: "A product with this barcode already exists in this shop" })

            const columns = Object.keys(updates)
            const result = await query(
                `UPDATE products SET ${columns.map(f => `${f}=?`).join(', ')} WHERE ID=? AND shop_id=?`,
                [...columns.map(f => updates[f]), req.params.id, req.shop.ID]
            )
            if( !result ) return res.status(400).json({ message: "Product details could not be saved" })
            if( startingStock !== null ) await setStockCount(req.shop.ID, product.ID, startingStock, 'initial', req.user.ID)
            const changed = Object.keys(updates)
                .filter(f => f === 'track_stock' ? updates.track_stock !== Number(product.track_stock) : String(updates[f]) !== String(product[f]))
                .map(f => f === 'track_stock' ? (updates.track_stock ? 'stock tracking on' : 'stock tracking off') : f.replace(/_/g, ' '))
            if( changed.length ) audit(req, 'product.updated', 'product', product.ID, `Edited ${updates.name || product.name}: ${changed.join(', ')}`)
            return res.json({ message: "Product details saved", products: await model.getAll(req.shop.ID) })
        },
        middlewares: MANAGE
    },
    {
        /**
         * Replace a product's selling units: { units: [{ ID?, name, units_per, price, barcode?, is_default? }] }.
         * Units left out are archived; past sales keep their own copy of name, price and amount.
         */
        method: "put",
        path: "/product/:id/units",
        callback: async (req, res) => {
            const model = new Product()
            const product = await model.get({ ID: req.params.id, shop_id: req.shop.ID })
            if( !product ) return res.status(404).json({ message: "Product not found" })

            const checked = await validateUnits(req.shop.ID, product, req.body.units)
            if( checked.error ) return res.status(400).json({ message: checked.error })
            const changes = await saveUnits(req.shop.ID, product.ID, checked.units, req.user.ID)
            if( changes.length ) audit(req, 'product.price', 'product', product.ID, `${product.name}: ${changes.join(', ')}`.slice(0, 255))

            res.json({ message: changes.length ? "Prices saved" : "No changes", products: await model.getAll(req.shop.ID) })
        },
        middlewares: MANAGE
    },
    {
        /** Set or replace a product's photo: { image: "<base64 or data: URL>" } (JPG, PNG or WebP, under 1 MB) */
        method: "put",
        path: "/product/:id/image",
        callback: async (req, res) => {
            const model = new Product()
            const product = await model.get({ ID: req.params.id, shop_id: req.shop.ID })
            if( !product ) return res.status(404).json({ message: "Product not found" })

            const saved = await saveProductImage(req.body.image)
            if( saved.error ) return res.status(400).json({ message: saved.error })
            const result = await query(`UPDATE products SET image=? WHERE ID=? AND shop_id=?`, [saved.file, product.ID, req.shop.ID])
            if( !result ) {
                await removeProductImage(saved.file)
                return res.status(500).json({ message: "Photo could not be saved" })
            }
            await removeProductImage(product.image)
            audit(req, 'product.updated', 'product', product.ID, `${product.image ? 'Changed' : 'Added'} photo of ${product.name}`)
            res.json({ message: "Photo saved", image: saved.file, products: await model.getAll(req.shop.ID) })
        },
        middlewares: MANAGE
    },
    {
        method: "delete",
        path: "/product/:id/image",
        callback: async (req, res) => {
            const model = new Product()
            const product = await model.get({ ID: req.params.id, shop_id: req.shop.ID })
            if( !product ) return res.status(404).json({ message: "Product not found" })
            if( !product.image ) return res.json({ message: "No photo to remove", products: await model.getAll(req.shop.ID) })

            await query(`UPDATE products SET image=NULL WHERE ID=? AND shop_id=?`, [product.ID, req.shop.ID])
            await removeProductImage(product.image)
            audit(req, 'product.updated', 'product', product.ID, `Removed photo of ${product.name}`)
            res.json({ message: "Photo removed", products: await model.getAll(req.shop.ID) })
        },
        middlewares: MANAGE
    },
    {
        /**
         * Archive (hide from the register) or restore a product. Products are never hard-deleted
         * because past transactions reference them.
         */
        method: "post",
        path: "/product/:id/archive",
        callback: async (req, res) => {
            const archived = req.body.archived === false || req.body.archived === 0 || req.body.archived === '0' ? 0 : 1
            if( !archived ) {
                const current = (await query(`SELECT archived FROM products WHERE ID=? AND shop_id=?`, [req.params.id, req.shop.ID]) || [])[0]
                const limit = current && Number(current.archived) ? await productLimitError(req.shop.ID) : null
                if( limit ) return planLimit(res, limit)
            }
            const result = await query(`UPDATE products SET archived=? WHERE ID=? AND shop_id=?`, [archived, req.params.id, req.shop.ID])
            if( !result ) return res.status(500).json({ message: "Could not update the product" })
            if( !result.affectedRows ) return res.status(404).json({ message: "Product not found" })
            const product = await new Product().get({ ID: req.params.id, shop_id: req.shop.ID })
            audit(req, archived ? 'product.archived' : 'product.restored', 'product', req.params.id, `${archived ? 'Archived' : 'Restored'} ${product ? product.name : 'a product'}`)
            res.json({ message: archived ? "Product archived" : "Product restored", products: await new Product().getAll(req.shop.ID) })
        },
        middlewares: MANAGE
    },
    {
        /**
         * Bulk add/update products from a spreadsheet (.xlsx or .csv) sent as base64 JSON:
         * { file: "<base64>" }. Columns (header row, any order): barcode, name, category (or categories),
         * unit (stock unit: pc, kg, g, L, ml, m), price (per 1 stock unit), cost (per 1 stock unit),
         * units (more ways to sell, e.g. "Pack:12:280|Box:144:3000" = name:amount:price),
         * price_per_pack + pieces_per_pack (older files), stock (turns on tracking and sets the count),
         * description (what's included, ingredients …), calories (kcal per serving).
         * Barcode is optional. Rows are matched to existing products by barcode, or by name when the row has no barcode.
         */
        method: "post",
        path: "/products/import",
        callback: async (req, res) => {
            const file = typeof req.body.file === 'string' ? req.body.file.replace(/^data:[^,]*,/, '') : ''
            if( !file ) return res.status(400).json({ message: "No file received" })
            const buffer = Buffer.from(file, 'base64')
            if( !buffer.length || buffer.length > MAX_IMPORT_BYTES ) return res.status(400).json({ message: "File must be under 4 MB" })

            let rows
            try {
                const sheet = xlsx.parse(buffer, { raw: false })[0]
                rows = sheet ? sheet.data : []
            } catch (e) {
                return res.status(400).json({ message: "Could not read the file. Use .xlsx or .csv." })
            }
            if( rows.length < 2 ) return res.status(400).json({ message: "The file has no product rows" })
            if( rows.length - 1 > MAX_IMPORT_ROWS ) return res.status(400).json({ message: `Import up to ${MAX_IMPORT_ROWS} products at a time` })

            const header = rows[0].map(h => String(h || '').trim().toLowerCase().replace(/\s+/g, '_'))
            const col = (name) => header.indexOf(name)
            const iBarcode = col('barcode'), iName = col('name'), iPrice = col('price'), iPack = col('price_per_pack')
            const iPackSize = col('pieces_per_pack'), iUnits = col('units'), iUnit = col('unit'), iCost = col('cost')
            const iCategory = col('category') !== -1 ? col('category') : col('categories')
            const iStock = col('stock'), iDescription = col('description'), iCalories = col('calories')
            if( iName === -1 ) return res.status(400).json({ message: "The header row needs at least a 'name' column" })

            const shop_id = req.shop.ID
            const all = await query(`SELECT ID, barcode, name, category_id, base_unit, allow_decimal FROM products WHERE shop_id=?`, [shop_id]) || []
            // Rows with a barcode match by barcode; rows without one match a barcode-less product by name
            const existing = new Map(all.filter(p => p.barcode).map(p => [p.barcode, p]))
            const unlabeled = new Map(all.filter(p => !p.barcode).map(p => [p.name.toLowerCase(), p]))
            const categories = new Map((await query(`SELECT ID, name FROM product_categories WHERE shop_id=?`, [shop_id]) || []).map(c => [c.name.toLowerCase(), c.ID]))
            const cell = (row, i) => i === -1 || row[i] === undefined || row[i] === null ? '' : String(row[i]).trim()

            const getCategoryId = async (name) => {
                const key = name.toLowerCase()
                if( categories.has(key) ) return categories.get(key)
                await query(`INSERT INTO product_categories (shop_id, name) VALUES (?, ?)`, [shop_id, name])
                const row = (await query(`SELECT ID FROM product_categories WHERE shop_id=? AND name=? ORDER BY date_created DESC LIMIT 1`, [shop_id, name]) || [])[0]
                if( row ) categories.set(key, row.ID)
                return row ? row.ID : null
            }

            const summary = { created: 0, updated: 0, skipped: 0, errors: [] }
            // New products beyond the plan's limit are skipped; updates to existing ones still apply
            const plan = await planForShop(shop_id)
            let room = plan.max_products === null ? Infinity : Math.max(0, plan.max_products - (await usage(shop_id)).products)
            let limited = 0
            const fail = (line, message) => {
                summary.skipped++
                if( summary.errors.length < 20 ) summary.errors.push(`Row ${line}: ${message}`)
            }

            for( let i = 1; i < rows.length; i++ ) {
                const row = rows[i] || []
                if( !row.some(cell => cell !== undefined && cell !== null && String(cell).trim() !== '') ) continue
                const line = i + 1
                const barcode = iBarcode === -1 ? '' : cleanText(row[iBarcode], 100), name = cleanText(row[iName], 100)
                if( barcode === null ) { fail(line, "barcode is too long"); continue }
                if( !name ) { fail(line, "missing or too-long name"); continue }

                const found = barcode ? existing.get(barcode) : unlabeled.get(name.toLowerCase())
                if( barcode && !found && await barcodeTaken(shop_id, barcode) ) { fail(line, "barcode is already used by another product's unit"); continue }
                const base_unit = cell(row, iUnit) || (found ? found.base_unit : 'pc')
                if( !BASE_UNITS.includes(base_unit) ) { fail(line, `unit must be one of ${BASE_UNITS.join(', ')}`); continue }
                const pieceName = { pc: 'Piece' }[base_unit] || base_unit

                // Units to set on this row (others the product already has are kept)
                const units = []
                const price = cell(row, iPrice)
                if( price !== '' ) units.push({ name: pieceName, units_per: 1, price: Number(price) })
                const packPrice = cell(row, iPack)
                if( packPrice !== '' ) units.push({ name: 'Pack', units_per: Number(cell(row, iPackSize) || 1), price: Number(packPrice) })
                if( cell(row, iUnits) ) {
                    const extra = parseUnitsCell(cell(row, iUnits))
                    if( !extra ) { fail(line, "units must look like Pack:12:280|Box:144:3000"); continue }
                    units.push(...extra)
                }
                if( units.some(u => !Number.isFinite(u.price) || u.price < 0 || !Number.isFinite(u.units_per) || u.units_per <= 0) ) {
                    fail(line, "price must be a number"); continue
                }
                const cost = readCost(cell(row, iCost) === '' ? undefined : cell(row, iCost))
                if( cost === false ) { fail(line, "cost must be a number from 0"); continue }
                // Blank description / calories cells leave the saved value alone
                const description = iDescription === -1 || cell(row, iDescription) === '' ? undefined : readDescription(cell(row, iDescription))
                if( description === false ) { fail(line, `description is too long (max ${MAX_DESCRIPTION} characters)`); continue }
                const calories = cell(row, iCalories) === '' ? undefined : readCalories(cell(row, iCalories))
                if( calories === false ) { fail(line, `calories must be a whole number from 0 to ${MAX_CALORIES}`); continue }

                const decimals = base_unit !== 'pc' || !!Number(found && found.allow_decimal)
                let stock = null
                if( cell(row, iStock) !== '' ) {
                    stock = stockAmount(cell(row, iStock), 0, MAX_STOCK, decimals)
                    if( stock === null ) { fail(line, decimals ? "stock must be a number from 0" : "stock must be a whole number from 0"); continue }
                }

                let category_id
                if( iCategory !== -1 ) {
                    const categoryName = cleanText(row[iCategory], 45)
                    if( categoryName === null ) { fail(line, "category name is too long"); continue }
                    category_id = categoryName ? await getCategoryId(categoryName) : null
                }

                const setUnits = async (product) => {
                    for( const unit of units ) {
                        const result = await upsertUnit(shop_id, product, unit, req.user.ID)
                        if( result.error ) return result.error
                    }
                    return null
                }
                const sets = ['base_unit=?'], params = [base_unit]
                if( base_unit !== 'pc' ) { sets.push('allow_decimal=1') }
                if( cost !== undefined ) { sets.push('cost=?'); params.push(cost) }
                if( description !== undefined ) { sets.push('description=?'); params.push(description) }
                if( calories !== undefined ) { sets.push('calories=?'); params.push(calories) }

                if( found ) {
                    sets.push('name=?'); params.push(name)
                    if( category_id !== undefined ) { sets.push('category_id=?'); params.push(category_id) }
                    await query(`UPDATE products SET ${sets.join(', ')} WHERE ID=? AND shop_id=?`, [...params, found.ID, shop_id])
                    found.base_unit = base_unit
                    const unitError = await setUnits(found)
                    if( unitError ) { fail(line, unitError); continue }
                    if( stock !== null ) {
                        await query(`UPDATE products SET track_stock = 1 WHERE ID = ?`, [found.ID])
                        await setStockCount(shop_id, found.ID, stock, 'adjustment', req.user.ID, 'Spreadsheet import')
                    }
                    summary.updated++
                } else {
                    if( room <= 0 ) { limited++; summary.skipped++; continue }
                    const model = new Product()
                    model.loadModel({ barcode: barcode || null, name })
                    model.category_id = category_id || null
                    model.shop_id = shop_id
                    model.user_id = req.user.ID
                    const created = await model.save()
                    if( !created || !created.length ) { fail(line, "could not be saved"); continue }
                    if( barcode ) existing.set(barcode, created[0])
                    else unlabeled.set(name.toLowerCase(), created[0])
                    room--
                    await query(`UPDATE products SET ${sets.join(', ')} WHERE ID=?`, [...params, created[0].ID])
                    created[0].base_unit = base_unit
                    const unitError = await setUnits(created[0])
                    if( unitError ) { summary.created++; fail(line, `added, but ${unitError}`); summary.skipped--; continue }
                    if( stock !== null ) {
                        await query(`UPDATE products SET track_stock = 1 WHERE ID = ?`, [created[0].ID])
                        await setStockCount(shop_id, created[0].ID, stock, 'initial', req.user.ID, 'Spreadsheet import')
                    }
                    summary.created++
                }
            }

            if( limited ) summary.errors.unshift(`${limited} new ${limited === 1 ? 'product was' : 'products were'} skipped: the ${plan.name} plan allows ${plan.max_products} active products. Upgrade the plan to add more.`)
            summary.plan_limited = limited
            audit(req, 'product.import', 'product', null, `Imported products: ${summary.created} added, ${summary.updated} updated, ${summary.skipped} skipped`)
            res.json({ message: `Import finished: ${summary.created} added, ${summary.updated} updated, ${summary.skipped} skipped`, ...summary })
        },
        middlewares: MANAGE
    },
    {
        /**
         * Change a tracked product's stock. reason: restock | return (adds quantity),
         * damaged (removes quantity), adjustment (sets the counted quantity).
         */
        method: "post",
        path: "/product/:id/stock",
        callback: async (req, res) => {
            const reason = req.body.reason
            if( !ADJUST_REASONS.includes(reason) ) return res.status(400).json({ message: "Choose restock, return, damaged or count" })
            const note = typeof req.body.note === 'string' ? req.body.note.trim().slice(0, 255) || null : null

            const product = await new Product().get({ ID: req.params.id, shop_id: req.shop.ID })
            if( !product ) return res.status(404).json({ message: "Product not found" })
            if( !Number(product.track_stock) ) return res.status(400).json({ message: "Turn on stock tracking for this product first" })
            const decimals = product.base_unit !== 'pc' || !!Number(product.allow_decimal)
            const quantity = stockAmount(req.body.quantity, 0, MAX_STOCK, decimals)
            if( quantity === null || (reason !== 'adjustment' && quantity <= 0) )
                return res.status(400).json({ message: decimals ? "Enter a quantity" : "Enter a whole number quantity" })

            const change = reason === 'adjustment'
                ? await setStockCount(req.shop.ID, product.ID, quantity, 'adjustment', req.user.ID, note)
                : await withTransaction(q => changeStock(q, {
                    shop_id: req.shop.ID, product_id: product.ID, delta: reason === 'damaged' ? -quantity : quantity,
                    reason, note, user_id: req.user.ID
                }))
            const after = change ? change.stock_after : Number(product.stock)
            const u = product.base_unit === 'pc' ? '' : ` ${product.base_unit}`
            const verb = { restock: `Restocked ${quantity}${u}`, return: `Returned ${quantity}${u}`, damaged: `Removed ${quantity}${u} damaged`, adjustment: `Counted ${quantity}${u}` }[reason]
            audit(req, 'stock.' + reason, 'product', product.ID, `${verb} × ${product.name} (now ${after}${u})`, note ? { note } : undefined)
            res.json({ message: `${product.name}: ${after}${u} in stock`, products: await new Product().getAll(req.shop.ID) })
        },
        middlewares: MANAGE
    },
    {
        method: "get",
        path: "/product/:id/stock-movements",
        callback: async (req, res) => {
            const product = await new Product().get({ ID: req.params.id, shop_id: req.shop.ID })
            if( !product ) return res.status(404).json({ message: "Product not found" })
            const rows = await query(
                `SELECT m.ID, m.quantity_change, m.stock_after, m.reason, m.note, m.date_created,
                        CONCAT_WS(' ', u.first_name, u.last_name) AS user_name
                 FROM stock_movements m LEFT JOIN users u ON u.ID = m.user_id
                 WHERE m.product_id = ? AND m.shop_id = ? ORDER BY m.date_created DESC, m.ID DESC LIMIT 100`,
                [product.ID, req.shop.ID]
            ) || []
            res.json(rows.map(r => ({ ...r, ID: String(r.ID) })))
        },
        middlewares: MANAGE
    },
    {
        method: "get",
        path: "/product/:id",
        callback: async (req, res) => {
            const product = await new Product().get({ ID: req.params.id, shop_id: req.shop.ID })
            if( !product ) return res.status(404).json({ message: "Product not found" })
            res.json(product)
        },
        middlewares: [verifyAuth, resolveShop]
    },
]
