import { useEffect, useMemo, useState } from "react";
import { categories } from "../data/products.js";
import ProductCard from "./ProductCard.jsx";
import UiIcon from "./UiIcon.jsx";

function SearchIcon() {
  return (
    <svg viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <circle
        cx="8.7"
        cy="8.7"
        r="5.8"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <path
        d="m13 13 4 4"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

export default function CatalogSection({
  products,
  isLoading,
  quantities,
  isAuthenticated,
  favoriteProductIds,
  favoritesLoading,
  onAdd,
  onToggleFavorite,
  onOpenProduct,
  onRequestLogin,
  onNotify,
}) {
  const [activeCategory, setActiveCategory] = useState("all");
  const [search, setSearch] = useState("");

  useEffect(() => {
    if (!isAuthenticated && activeCategory === "favorites") setActiveCategory("all");
  }, [activeCategory, isAuthenticated]);

  const visibleProducts = useMemo(() => {
    const query = search.trim().toLocaleLowerCase("ru-RU");
    return products.filter((product) => {
      const matchesCategory = activeCategory === "favorites"
        ? favoriteProductIds.includes(product.id)
        : activeCategory === "all" || product.category === activeCategory;
      const searchableText =
        `${product.name} ${product.categoryName} ${product.description}`.toLocaleLowerCase(
          "ru-RU",
        );
      return matchesCategory && searchableText.includes(query);
    });
  }, [activeCategory, favoriteProductIds, products, search]);

  function addProduct(id, variantName) {
    onAdd(id, variantName);
    onNotify("Добавили в корзину");
  }

  return (
    <section className="catalog section" id="catalog">
      <div className="container">
        <div className="section-heading">
          <div>
            <p className="eyebrow">
              <span /> НАЙДЁТСЯ ПОВОД ОТМЕТИТЬ
            </p>
            <h2>
              Выбирайте <em>свой символ</em>
            </h2>
          </div>
          <p className="section-heading__aside">
            Для личных рекордов и спортивных событий,
            <br />
            первого старта и большого турнира.
          </p>
        </div>

        <div className="catalog__toolbar">
          <div className="category-list" role="group" aria-label="Фильтр по категориям">
            {categories.map((category) => (
              <button
                className={`category-chip${activeCategory === category.id ? " is-active" : ""}`}
                type="button"
                key={category.id}
                aria-pressed={activeCategory === category.id}
                onClick={() => setActiveCategory(category.id)}
              >
                {category.label}
                {category.id === "all" && <span>{products.length}</span>}
              </button>
            ))}
            {isAuthenticated && (
            <button
              className={`category-chip category-chip--favorites${activeCategory === "favorites" ? " is-active" : ""}`}
              type="button"
              aria-pressed={activeCategory === "favorites"}
              onClick={() => setActiveCategory("favorites")}
            >
              <UiIcon name="heart" /> Избранное <span>{favoriteProductIds.length}</span>
            </button>
            )}
          </div>
          <label className="catalog-search">
            <SearchIcon />
            <input
              type="search"
              placeholder="Найти награду"
              aria-label="Поиск по товарам"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </label>
        </div>

        <div className="products-grid" aria-live="polite">
          {isLoading ? (
            <div className="catalog-empty" role="status">Загружаем актуальный каталог…</div>
          ) : visibleProducts.length ? (
            visibleProducts.map((product, index) => (
              <ProductCard
                key={product.id}
                product={product}
                quantities={quantities}
                isFavorite={favoriteProductIds.includes(product.id)}
                favoritesLoading={favoritesLoading}
                isAuthenticated={isAuthenticated}
                onAdd={addProduct}
                onToggleFavorite={onToggleFavorite}
                onOpenDetails={onOpenProduct}
                onRequestLogin={onRequestLogin}
                index={index}
              />
            ))
          ) : (
            <div className="catalog-empty">
              <b>{activeCategory === "favorites" && !search ? "В избранном пока пусто" : "Ничего не нашлось"}</b>
              {activeCategory === "favorites" && !search
                ? "Отмечайте товары сердечком, чтобы сохранить их здесь."
                : "Попробуйте изменить запрос или выбрать другую категорию."}
            </div>
          )}
        </div>

        <div className="catalog__foot">
          <p>Цены и изображения представлены для примера и будут уточнены.</p>
          <a className="text-link" href="#contacts">
            Нужен большой тираж? Обсудим <span><UiIcon name="arrow-up-right" /></span>
          </a>
        </div>
      </div>
    </section>
  );
}
