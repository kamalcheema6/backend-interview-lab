CREATE TABLE products (
  id INT PRIMARY KEY,
  category_id INT NOT NULL,
  name VARCHAR(100) NOT NULL,
  active TINYINT NOT NULL,
  price_paise INT NOT NULL,
  created_at DATETIME NOT NULL
);
CREATE TABLE inventory (
  product_id INT PRIMARY KEY,
  stock INT NOT NULL,
  CHECK (stock >= 0)
);
CREATE TABLE orders (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  product_id INT NOT NULL,
  buyer VARCHAR(64) NOT NULL,
  request_key VARCHAR(64) NOT NULL,
  UNIQUE KEY buyer_request (buyer, request_key),
  KEY orders_product (product_id)
);
CREATE TABLE digits (n INT PRIMARY KEY);
INSERT INTO digits VALUES (0),(1),(2),(3),(4),(5),(6),(7),(8),(9);
INSERT INTO products
SELECT n+1, 1+MOD(n,10),
  CONCAT(ELT(1+MOD(n,10),'Laptop','Phone','Headphones','Camera','Monitor','Router','Keyboard','Speaker','Watch','Tablet'),' ',n+1),
  IF(MOD(FLOOR(n/10),10)=0,0,1), 49900+MOD(n*137,250000),
  TIMESTAMP('2025-01-01 00:00:00') + INTERVAL FLOOR(n/24) HOUR
FROM (
  SELECT a.n+10*b.n+100*c.n+1000*d.n+10000*e.n AS n
  FROM digits a CROSS JOIN digits b CROSS JOIN digits c CROSS JOIN digits d CROSS JOIN digits e
) AS seed;
ALTER TABLE products ADD INDEX listing_idx (category_id,active,created_at DESC,id DESC);
DROP TABLE digits;
