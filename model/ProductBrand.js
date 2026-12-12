const Model = require("../core/model");

class ProductBrand extends Model {
    _table = "product_brands"
    _columns = ['ID', 'shop_id', 'name', 'description', 'image', 'date_created']
}

module.exports = ProductBrand;
