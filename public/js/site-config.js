/*
 * SITE CONFIG — put your own sale banners / ads here.
 *
 * 1. Copy your image into  public/images/banners/
 * 2. Set its path in `img` below (e.g. "/images/banners/diwali-sale.jpg")
 * 3. Set `link` to where a click should go (e.g. "/category/1" or "/search?q=laptop")
 *
 * Leave `img` empty ("") and a neat placeholder with the recommended size is shown instead.
 * If an image file is missing, the placeholder shows too, so nothing breaks.
 */
window.SITE_CONFIG = {
  // Hero carousel under the category strip. Recommended size: 1250 x 250 px
  banners: [
    { img: "/images/banners/banner-1.png", link: "/category/1", alt: "Sale banner 1" },
    { img: "/images/banners/banner-2.png", link: "/category/2", alt: "Sale banner 2" },
    { img: "/images/banners/banner-3.png", link: "/category/3", alt: "Sale banner 3" },
    { img: "/images/banners/banner-4.png", link: "/category/4", alt: "Sale banner 4" },
    { img: "/images/banners/banner-5.png", link: "/category/5", alt: "Sale banner 5" },
    { img: "/images/banners/banner-6.png", link: "/category/6", alt: "Sale banner 6" },
    { img: "/images/banners/banner-7.png", link: "/category/7", alt: "Sale banner 7" }
  ],

  // Tall ad panel next to a shelf. Recommended size: 280 x 330 px
  sideAds: {
    deals:  { img: "/images/banners/side-1.png", link: "/category/1", alt: "Side ad 1" },
    shelf1: { img: "/images/banners/side-2.png", link: "/category/1", alt: "Side ad 2" }
  },

  // Wide strip between shelves. Recommended size: 1250 x 140 px
  stripBanner: { img: "/images/banners/strip-1.png", link: "/category/2", alt: "Promo strip" },

  // Banner at the top of every category / search page. Recommended size: 1000 x 120 px
  
categoryBanners: {
  "Beauty & Personal Care": {
    img: "/images/banners/beauty-personal-care.png",
    alt: "Beauty and personal care"
  },
  "Books": {
    img: "/images/banners/books.png",
    alt: "Books and study"
  },
  "Electronics": {
    img: "/images/banners/electronics.png",
    alt: "Electronics deals"
  },
  "Fashion": {
    img: "/images/banners/fashion.png",
    alt: "Fashion collection"
  },
  "Grocery & Gourmet": {
    img: "/images/banners/grocery-gourmet.png",
    alt: "Grocery and gourmet"
  },
  "Home & Kitchen": {
    img: "/images/banners/home-kitchen.png",
    alt: "Home and kitchen"
  },
  "Sports & Fitness": {
    img: "/images/banners/sports-fitness.png",
    alt: "Sports and fitness"
  },
  "Toys & Baby": {
    img: "/images/banners/toys-baby.png",
    alt: "Toys and baby"
  }
},


  autoplayMs: 4500
};
