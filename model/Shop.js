const Model = require("../core/model")
const {query, withRetry} = require("../core/db")
const {freeSlugFor} = require("../core/slugs")
const {effectivePlan, isExpired} = require("../core/plans")

class Shop extends Model {
    _table = "shops"
    _columns = ['ID', 'name', 'slug', 'owner_id', 'business_type', 'business_details', 'address', 'phone', 'receipt_footer', 'date_created']

    static ROLES = ['owner', 'manager', 'cashier']

    /** Never send the stored payment key to the browser, only whether one is set */
    static clean( row ) {
        if( !row ) return row
        const { paymongo_secret_enc, ...shop } = row
        shop.paymongo_connected = !!paymongo_secret_enc
        // MySQL returns JSON columns parsed; MariaDB stores them as text
        for( const field of ['business_details', 'hours', 'delivery_zones', 'qr_codes'] ) {
            if( typeof shop[field] === 'string' ) {
                try { shop[field] = JSON.parse(shop[field]) } catch (_) { shop[field] = null }
            }
        }
        return shop
    }

    /** clean() plus the plan the shop runs on right now (limits and features) */
    static async withPlan( row ) {
        if( !row ) return row
        const shop = Shop.clean(row)
        const plan = await effectivePlan(row)
        shop.plan = plan
        shop.plan_expired = row.plan_code !== plan.code && isExpired(row)
        return shop
    }

    /**
     * Shops the user belongs to, each with the user's role in it
     */
    async forUser( user_id ) {
        return await query(
            `SELECT shops.*, shop_members.role
             FROM shop_members INNER JOIN shops ON shop_members.shop_id = shops.ID
             WHERE shop_members.user_id = ? ORDER BY shops.name ASC`,
            [user_id]
        ).then(rows => Promise.all((rows || []).map(Shop.withPlan)))
    }

    /**
     * The shop with the user's role in it, or null when the user is not a member
     */
    async membership( shop_id, user_id ) {
        const result = await query(
            `SELECT shops.*, shop_members.role
             FROM shop_members INNER JOIN shops ON shop_members.shop_id = shops.ID
             WHERE shop_members.shop_id = ? AND shop_members.user_id = ? LIMIT 1`,
            [shop_id, user_id]
        )
        return result && result.length ? await Shop.withPlan(result[0]) : null
    }

    /**
     * Create a shop and make the creator its owner. Returns the shop (with role) or false.
     * extra: optional { business_type, business_details, address, phone } from onboarding.
     * Two shops with the same name created at once can race for one slug: the loser hits the
     * UNIQUE key, and withRetry runs it again, which picks the next free slug ("name-2").
     */
    async create( name, owner_id, extra = {} ) {
        try {
            const shop_id = await withRetry(async (q) => {
                const slug = await freeSlugFor(q, name)
                await q(
                    `INSERT INTO ${this._table} (name, slug, owner_id, business_type, business_details, address, phone) VALUES (?, ?, ?, ?, ?, ?, ?)`,
                    [name, slug, owner_id, extra.business_type || null, extra.business_details ? JSON.stringify(extra.business_details) : null, extra.address || null, extra.phone || null]
                )
                const shop = (await q(`SELECT ID FROM ${this._table} WHERE slug = ? LIMIT 1`, [slug]))[0]
                await q(`INSERT INTO shop_members (shop_id, user_id, role) VALUES (?, ?, 'owner')`, [shop.ID, owner_id])
                return shop.ID
            })
            return await this.membership(shop_id, owner_id)
        } catch (e) {
            console.log(e)
            return false
        }
    }
}

module.exports = Shop
