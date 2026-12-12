/**
 * Modifiers / add-ons: size, sugar level, extra shot, toppings …
 * A shop defines groups (e.g. "Milk") with options (e.g. "Oat milk +25") and links each group to the products that offer it.
 * A sold line stores a copy of what was picked, and its price already includes the add-ons.
 * Prices always come from here (the database), never from the client.
 */
const {query, withTransaction} = require("./db")

const MAX_GROUPS = 100
const MAX_OPTIONS = 30
const MAX_GROUPS_PER_PRODUCT = 15
const MAX_PRICE = 1000000
const NOTE_MAX = 200

const money = (value) => Math.round(Number(value || 0) * 100) / 100
const isId = (v) => (typeof v === 'string' || typeof v === 'number') && /^\d{1,20}$/.test(String(v))

const cleanText = (value, max) => {
    if( value === undefined || value === null ) return ''
    if( typeof value === 'number' ) value = String(value)
    if( typeof value !== 'string' ) return null
    const text = value.trim().replace(/\s+/g, ' ')
    return text.length > max ? null : text
}

const optionView = (o) => ({
    ID: String(o.ID),
    name: o.name,
    price: money(o.price),
    is_default: !!Number(o.is_default),
    available: !!Number(o.available),
})

/** "Pick 1", "Pick up to 3", "Pick 1 to 2" … for staff and customers */
const groupRule = (min, max) => {
    if( max === 1 ) return min ? 'Pick 1' : 'Optional, pick 1'
    if( !max ) return min ? `Pick at least ${min}` : 'Optional'
    if( min === max ) return `Pick ${min}`
    return min ? `Pick ${min} to ${max}` : `Optional, up to ${max}`
}

/**
 * Active groups of a shop with their active options (sold-out ones included, marked available: false).
 * Returns a Map of group ID → { ID, name, min_select, max_select, rule, options }
 */
const groupsForShop = async (shop_id) => {
    const groups = await query(
        `SELECT ID, name, min_select, max_select, sort FROM modifier_groups WHERE shop_id = ? AND archived = 0 ORDER BY sort ASC, name ASC`,
        [shop_id]
    ) || []
    const options = await query(
        `SELECT ID, group_id, name, price, is_default, available FROM modifier_options
         WHERE shop_id = ? AND archived = 0 ORDER BY sort ASC, ID ASC`,
        [shop_id]
    ) || []
    const byId = new Map()
    for( const g of groups ) {
        const min = Number(g.min_select), max = Number(g.max_select)
        byId.set(String(g.ID), { ID: String(g.ID), name: g.name, min_select: min, max_select: max, rule: groupRule(min, max), options: [] })
    }
    for( const o of options ) {
        const group = byId.get(String(o.group_id))
        if( group ) group.options.push(optionView(o))
    }
    return byId
}

/** Map of product ID → the groups it offers, in order */
const modifiersForShop = async (shop_id, groups = null) => {
    groups = groups || await groupsForShop(shop_id)
    const links = await query(
        `SELECT l.product_id, l.group_id FROM product_modifier_groups l
         INNER JOIN products p ON p.ID = l.product_id
         WHERE p.shop_id = ? ORDER BY l.sort ASC`,
        [shop_id]
    ) || []
    const byProduct = new Map()
    for( const link of links ) {
        const group = groups.get(String(link.group_id))
        if( !group || !group.options.length ) continue
        if( !byProduct.has(link.product_id) ) byProduct.set(link.product_id, [])
        byProduct.get(link.product_id).push(group)
    }
    return byProduct
}

/** Groups for the manage screen, each with the IDs of the products that use it */
const listGroups = async (shop_id) => {
    const groups = await groupsForShop(shop_id)
    const links = await query(
        `SELECT l.group_id, l.product_id FROM product_modifier_groups l
         INNER JOIN products p ON p.ID = l.product_id
         WHERE p.shop_id = ? AND p.archived = 0`,
        [shop_id]
    ) || []
    return [...groups.values()].map(g => ({
        ...g,
        product_ids: links.filter(l => String(l.group_id) === g.ID).map(l => l.product_id),
    }))
}

/**
 * Checks the add-ons picked for one sold line: { modifiers: [optionId, …], note }.
 * Returns { modifiers: [{ group, name, price }], extra, note } or { error } (a message for the cashier or customer).
 */
const resolveModifiers = async (shop_id, product, picked, rawNote) => {
    const note = cleanText(rawNote, NOTE_MAX)
    if( note === null ) return { error: `The note for ${product.name} is too long (max ${NOTE_MAX} characters)` }

    if( picked === undefined || picked === null ) picked = []
    if( !Array.isArray(picked) || picked.length > 100 || !picked.every(isId) ) return { error: `Invalid add-ons for ${product.name}` }
    const ids = [...new Set(picked.map(String))]

    const groups = (await modifiersForShop(shop_id)).get(product.ID) || []
    const chosen = []
    let extra = 0
    let matched = 0
    for( const group of groups ) {
        const options = group.options.filter(o => ids.includes(o.ID))
        matched += options.length
        const soldOut = options.find(o => !o.available)
        if( soldOut ) return { error: `${soldOut.name} is sold out. Please choose something else for ${product.name}.` }
        if( options.length < group.min_select )
            return { error: group.min_select === 1 ? `Choose a ${group.name.toLowerCase()} for ${product.name}` : `Choose at least ${group.min_select} ${group.name.toLowerCase()} for ${product.name}` }
        if( group.max_select && options.length > group.max_select )
            return { error: group.max_select === 1
                ? `Choose only one ${group.name.toLowerCase()} for ${product.name}`
                : `Choose up to ${group.max_select} ${group.name.toLowerCase()} for ${product.name}` }
        for( const o of options ) {
            chosen.push({ group: group.name, name: o.name, price: o.price })
            extra += o.price
        }
    }
    // Something picked that this product doesn't offer (removed or changed since the cart was filled)
    if( matched !== ids.length ) return { error: `The add-ons for ${product.name} have changed. Please add it again.` }
    return { modifiers: chosen, extra: money(extra), note }
}

/** Short text of a line's add-ons and note, e.g. "Large, Oat milk · no ice" */
const modifiersLabel = (modifiers, note) => {
    const parts = (modifiers || []).map(m => m.name)
    return [parts.join(', '), note || ''].filter(Boolean).join(' · ')
}

/** Stored JSON → array (empty when none or unreadable) */
const parseModifiers = (value) => {
    if( !value ) return []
    if( Array.isArray(value) ) return value
    try {
        const list = JSON.parse(value)
        return Array.isArray(list) ? list.map(m => ({ group: String(m.group || ''), name: String(m.name || ''), price: money(m.price) })) : []
    } catch (e) {
        return []
    }
}

/** Array → JSON for storage (NULL when nothing was picked) */
const storeModifiers = (modifiers) => {
    const list = parseModifiers(modifiers)
    return list.length ? JSON.stringify(list) : null
}

/** Sold line row from the database → API shape (modifiers as an array, note) */
const withModifiers = (item) => ({ ...item, modifiers: parseModifiers(item.modifiers), note: item.note || null })

/**
 * Validates a group from the manage screen:
 * { name, required, max_select (0 = no limit), options: [{ ID?, name, price, is_default, available }] }
 */
const validateGroup = (body = {}) => {
    const name = cleanText(body.name, 60)
    if( !name ) return { error: "Group name is required (max 60 characters)" }
    if( !Array.isArray(body.options) || !body.options.length ) return { error: "Add at least one option" }
    if( body.options.length > MAX_OPTIONS ) return { error: `A group can have up to ${MAX_OPTIONS} options` }

    const options = []
    for( const [i, raw] of body.options.entries() ) {
        if( !raw || typeof raw !== 'object' ) return { error: `Option ${i + 1} is invalid` }
        const optionName = cleanText(raw.name, 60)
        if( !optionName ) return { error: `Option ${i + 1} needs a name (max 60 characters)` }
        const price = raw.price === undefined || raw.price === null || raw.price === '' ? 0 : Number(raw.price)
        if( !Number.isFinite(price) || price < 0 || price > MAX_PRICE ) return { error: `${optionName}: price must be a number from 0` }
        if( options.some(o => o.name.toLowerCase() === optionName.toLowerCase()) ) return { error: `Two options are named ${optionName}` }
        options.push({
            ID: isId(raw.ID) ? String(raw.ID) : null,
            name: optionName,
            price: money(price),
            is_default: !!raw.is_default,
            available: raw.available === undefined ? true : !!raw.available,
        })
    }

    const max_select = Number(body.max_select === undefined || body.max_select === null || body.max_select === '' ? 1 : body.max_select)
    if( !Number.isInteger(max_select) || max_select < 0 || max_select > MAX_OPTIONS ) return { error: "Choose how many options can be picked" }
    const min_select = body.required ? Math.max(1, Number.isInteger(Number(body.min_select)) ? Number(body.min_select) : 1) : 0
    if( max_select && min_select > max_select ) return { error: "Required picks can't be more than the most allowed" }
    if( min_select > options.length ) return { error: "The group needs more options than it requires" }

    const defaults = options.filter(o => o.is_default)
    if( max_select && defaults.length > max_select ) return { error: `Only ${max_select} option${max_select === 1 ? '' : 's'} can be pre-selected` }

    const product_ids = body.product_ids === undefined ? undefined : body.product_ids
    if( product_ids !== undefined && (!Array.isArray(product_ids) || product_ids.length > 5000 || !product_ids.every(id => typeof id === 'string' && id.length <= 45)) )
        return { error: "Invalid product list" }

    return { name, min_select, max_select, options, product_ids }
}

/** Creates or replaces a group and its options. Options left out are archived (past sales keep their own copy). */
const saveGroup = async (shop_id, group_id, data) => withTransaction(async (q) => {
    if( group_id ) {
        const found = await q(`SELECT ID FROM modifier_groups WHERE ID = ? AND shop_id = ? AND archived = 0 FOR UPDATE`, [group_id, shop_id])
        if( !found.length ) return { error: "Add-on group not found", status: 404 }
        await q(`UPDATE modifier_groups SET name = ?, min_select = ?, max_select = ? WHERE ID = ?`, [data.name, data.min_select, data.max_select, group_id])
    } else {
        const count = (await q(`SELECT COUNT(*) AS n FROM modifier_groups WHERE shop_id = ? AND archived = 0`, [shop_id]))[0].n
        if( Number(count) >= MAX_GROUPS ) return { error: `A shop can have up to ${MAX_GROUPS} add-on groups` }
        group_id = String((await q(`SELECT UUID_SHORT() AS id`))[0].id)
        const sort = (await q(`SELECT COALESCE(MAX(sort), -1) + 1 AS s FROM modifier_groups WHERE shop_id = ?`, [shop_id]))[0].s
        await q(`INSERT INTO modifier_groups (ID, shop_id, name, min_select, max_select, sort) VALUES (?, ?, ?, ?, ?, ?)`,
            [group_id, shop_id, data.name, data.min_select, data.max_select, sort])
    }

    const existing = await q(`SELECT ID, name, archived FROM modifier_options WHERE group_id = ? AND shop_id = ?`, [group_id, shop_id])
    const kept = new Set()
    for( const [sort, option] of data.options.entries() ) {
        let current = option.ID ? existing.find(o => String(o.ID) === option.ID) : null
        if( !current ) current = existing.find(o => !kept.has(String(o.ID)) && o.name.toLowerCase() === option.name.toLowerCase())
        if( current && !kept.has(String(current.ID)) ) {
            kept.add(String(current.ID))
            await q(`UPDATE modifier_options SET name = ?, price = ?, is_default = ?, available = ?, sort = ?, archived = 0 WHERE ID = ?`,
                [option.name, option.price, option.is_default ? 1 : 0, option.available ? 1 : 0, sort, current.ID])
            continue
        }
        const ID = String((await q(`SELECT UUID_SHORT() AS id`))[0].id)
        await q(`INSERT INTO modifier_options (ID, shop_id, group_id, name, price, is_default, available, sort) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [ID, shop_id, group_id, option.name, option.price, option.is_default ? 1 : 0, option.available ? 1 : 0, sort])
        kept.add(ID)
    }
    for( const o of existing ) {
        if( !kept.has(String(o.ID)) && !Number(o.archived) ) await q(`UPDATE modifier_options SET archived = 1 WHERE ID = ?`, [o.ID])
    }

    if( data.product_ids !== undefined ) {
        const products = data.product_ids.length
            ? await q(`SELECT ID FROM products WHERE shop_id = ? AND ID IN (${data.product_ids.map(() => '?').join(',')})`, [shop_id, ...data.product_ids])
            : []
        const wanted = new Set(products.map(p => p.ID))
        const linked = await q(
            `SELECT l.product_id FROM product_modifier_groups l INNER JOIN products p ON p.ID = l.product_id WHERE l.group_id = ? AND p.shop_id = ?`,
            [group_id, shop_id]
        )
        for( const link of linked ) {
            if( !wanted.has(link.product_id) ) await q(`DELETE FROM product_modifier_groups WHERE product_id = ? AND group_id = ?`, [link.product_id, group_id])
        }
        const have = new Set(linked.map(l => l.product_id))
        for( const product_id of wanted ) {
            if( have.has(product_id) ) continue
            const sort = (await q(`SELECT COALESCE(MAX(sort), -1) + 1 AS s FROM product_modifier_groups WHERE product_id = ?`, [product_id]))[0].s
            await q(`INSERT INTO product_modifier_groups (product_id, group_id, sort) VALUES (?, ?, ?)`, [product_id, group_id, sort])
        }
    }
    return { ID: group_id }
})

/** Archives a group and unlinks it from every product */
const archiveGroup = async (shop_id, group_id) => withTransaction(async (q) => {
    const group = (await q(`SELECT ID, name FROM modifier_groups WHERE ID = ? AND shop_id = ? AND archived = 0 FOR UPDATE`, [group_id, shop_id]))[0]
    if( !group ) return null
    await q(`UPDATE modifier_groups SET archived = 1 WHERE ID = ?`, [group.ID])
    await q(`DELETE FROM product_modifier_groups WHERE group_id = ?`, [group.ID])
    return group
})

/** Sets which groups a product offers, in the given order */
const setProductGroups = async (shop_id, product_id, group_ids) => {
    if( !Array.isArray(group_ids) || group_ids.length > MAX_GROUPS_PER_PRODUCT || !group_ids.every(isId) )
        return { error: `Choose up to ${MAX_GROUPS_PER_PRODUCT} add-on groups` }
    const ids = [...new Set(group_ids.map(String))]
    const valid = ids.length
        ? await query(`SELECT ID FROM modifier_groups WHERE shop_id = ? AND archived = 0 AND ID IN (${ids.map(() => '?').join(',')})`, [shop_id, ...ids]) || []
        : []
    if( valid.length !== ids.length ) return { error: "An add-on group was not found. Reload and try again." }
    await withTransaction(async (q) => {
        await q(`DELETE FROM product_modifier_groups WHERE product_id = ?`, [product_id])
        for( const [sort, group_id] of ids.entries() )
            await q(`INSERT INTO product_modifier_groups (product_id, group_id, sort) VALUES (?, ?, ?)`, [product_id, group_id, sort])
    })
    return { ok: true }
}

module.exports = {
    NOTE_MAX, groupsForShop, modifiersForShop, listGroups, resolveModifiers, modifiersLabel,
    parseModifiers, storeModifiers, withModifiers, validateGroup, saveGroup, archiveGroup, setProductGroups,
}
