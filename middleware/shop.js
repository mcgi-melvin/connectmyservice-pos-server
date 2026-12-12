const Shop = require("../model/Shop")

const SHOP_HEADER = "X-Shop-ID"

/**
 * Resolves the shop the request acts on from the X-Shop-ID header and checks the
 * signed-in user is a member of it. Must run after verifyAuth.
 * Sets req.shop = { ID, name, slug, owner_id, role }
 */
const resolveShop = async (req, res, next) => {
    const shop_id = (req.get(SHOP_HEADER) || "").trim()

    if( !shop_id ) return res.status(400).json({message: "No shop selected"})

    const shop = await new Shop().membership(shop_id, req.user.ID)

    // Same response for "doesn't exist" and "not yours", so shop IDs can't be probed
    if( !shop ) return res.status(403).json({message: "You don't have access to this shop"})

    // Platform admins can suspend a shop; its staff can still see the shop in their list, nothing more
    if( shop.status === 'suspended' )
        return res.status(403).json({code: 'shop_suspended', message: `This shop has been suspended${shop.suspended_reason ? `: ${shop.suspended_reason}` : ''}. Contact support to restore it.`})

    req.shop = shop
    next()
}

/**
 * Allow only members with one of the given roles in the current shop
 */
const requireShopRole = (...roles) => (req, res, next) => {
    if( !req.shop || !roles.includes(req.shop.role) )
        return res.status(403).json({message: "Your role in this shop can't do that"})
    next()
}

module.exports = { resolveShop, requireShopRole, SHOP_HEADER }
