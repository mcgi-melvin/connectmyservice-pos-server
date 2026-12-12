const Model = require("../core/model");

class ProductCategory extends Model {
    _primary_key = "ID"
    _table = "product_categories"
    _columns = ['ID', 'shop_id', 'name', 'description', 'date_created']
}

module.exports = ProductCategory
