/* eslint-disable @typescript-eslint/no-unused-vars */
/* eslint-disable @typescript-eslint/no-explicit-any */
// File: src/lib/contentful.ts
// UPDATED: Safe batching, caching, getRelatedProducts, getAllProducts, fixed typos

import { createClient } from "contentful";
import { Product } from "@/types/product";
import { Service } from "@/types/service";
import { unstable_cache } from "next/cache";
import { cache } from "react";

// ─────────────────────────────────────────────
// CLIENT
// ─────────────────────────────────────────────
const client = createClient({
  space: process.env.CONTENTFUL_SPACE_ID!,
  accessToken: process.env.CONTENTFUL_ACCESS_TOKEN!,
});

const BATCH_SIZE = 500;

// Sementara 3 jam. Dinaikkan ke 604800 (7 hari) setelah webhook aktif.
const CACHE_REVALIDATE = 604800;

// ─────────────────────────────────────────────
// UTILITY: Extract plain text from Contentful rich text
// ─────────────────────────────────────────────
function extractTextFromRichText(richText: any): string {
  if (!richText || !richText.content) return "";

  let text = "";
  const traverse = (nodes: any[]) => {
    if (!Array.isArray(nodes)) return;
    nodes.forEach((node) => {
      if (node.nodeType === "text" && node.value) {
        text += node.value + " ";
      }
      if (node.content && Array.isArray(node.content)) {
        traverse(node.content);
      }
    });
  };

  if (Array.isArray(richText.content)) {
    traverse(richText.content);
  }

  return text.trim();
}

// ─────────────────────────────────────────────
// TRANSFORM: Contentful entry → Product type
// ─────────────────────────────────────────────
function transformProduct(
  item: any,
  context: "list" | "detail" = "list",
): Product {
  const fields = item.fields || {};

  const getField = (fieldName: string, defaultValue: any = "") => {
    return fields[fieldName] ?? defaultValue;
  };

  const getStringField = (
    fieldName: string,
    defaultValue: string = "",
  ): string => {
    const value = fields[fieldName];
    if (typeof value === "string") return value;
    if (value && typeof value === "object" && value.content) {
      return extractTextFromRichText(value);
    }
    return defaultValue;
  };

  const getDescriptionField = () => {
    const value = fields.description;
    if (!value) return "No description available";
    if (typeof value === "string") return value;
    if (value && typeof value === "object" && value.nodeType && value.content) {
      if (context === "detail") {
        return value; // Preserve rich text object for detail pages
      } else {
        return extractTextFromRichText(value) || "No description available";
      }
    }
    if (value && typeof value === "object") {
      try {
        return JSON.stringify(value).substring(0, 200) + "...";
      } catch {
        return "Description available";
      }
    }
    return String(value || "No description available");
  };

  const getAssetUrl = (asset: any): string => {
    if (!asset || !asset.fields || !asset.fields.file) return "";
    return `https:${asset.fields.file.url}`;
  };

  const getImages = (images: any[]): string[] => {
    if (!Array.isArray(images)) return [];
    return images
      .filter((img) => img && img.fields && img.fields.file)
      .map((img) => `https:${img.fields.file.url}`);
  };

  return {
    id: String(item.sys?.id || ""),
    name: String(getStringField("name", "Unnamed Product")),
    slug: String(getStringField("slug", "")),
    brand: String(getStringField("brand", "")),
    category: String(getStringField("category", "")),
    model: String(getStringField("model", "")),
    description: getDescriptionField(),
    specification: getField("specifications", []),
    images: getImages(getField("images", [])),
    datasheet: getField("datasheets")
      ? getAssetUrl(getField("datasheets"))
      : undefined,
    price: getField("price") ? Number(getField("price")) : undefined,
    priceNote: String(getStringField("priceNote", "")),
    showPrice: Boolean(getField("showPrice", false)),
    inStock: Boolean(getField("inStock", false)),
    feature: Boolean(
      getField("featured", false) || getField("isFeatured", false),
    ),
    seoTitle: String(getStringField("seoTitle", "")),
    seoDescription: String(getStringField("seoDescription", "")),
    createdAt: String(item.sys?.createdAt || new Date().toISOString()),
    // ✅ FIXED: was "updateAt" (typo) — now correctly "updatedAt"
    updatedAt: String(
      item.sys?.updatedAt || item.sys?.createdAt || new Date().toISOString(),
    ),
  };
}

// ─────────────────────────────────────────────
// KATALOG RINGKAS (disimpan di cache)
// ─────────────────────────────────────────────
// Hanya data yang dipakai kartu produk, pencarian, related dan sitemap.
// "description" diisi seoDescription; kalau kosong, potongan deskripsi.
function toCatalogProduct(item: any): Product {
  const product = transformProduct(item, "list");

  return {
    ...product,
    description: product.seoDescription || product.description.slice(0, 160),
    specification: [],
    images: product.images.slice(0, 1),
    seoTitle: "",
    seoDescription: "",
  };
}

// Satu batch = 1 panggilan Contentful = 1 item cache (harus di bawah 2 MB)
const getCatalogBatch = unstable_cache(
  async (skip: number) => {
    const response = await client.getEntries({
      content_type: "product",
      limit: BATCH_SIZE,
      skip,
      order: ["-sys.createdAt"],
    } as any);

    return {
      total: response.total,
      products: response.items.map(toCatalogProduct),
    };
  },
  ["catalog-v1"],
  { tags: ["products"], revalidate: CACHE_REVALIDATE },
);

// Tanpa try/catch: kalau Contentful error, jangan dianggap "produk kosong"
export const getAllProducts = cache(
  async (): Promise<{ products: Product[]; total: number }> => {
    const first = await getCatalogBatch(0);
    const products = [...first.products];

    for (let skip = BATCH_SIZE; skip < first.total; skip += BATCH_SIZE) {
      const batch = await getCatalogBatch(skip);
      products.push(...batch.products);
    }

    return { products, total: first.total };
  },
);

// ─────────────────────────────────────────────
// getRelatedProducts — dari katalog, tanpa query tambahan
// ─────────────────────────────────────────────
export async function getRelatedProducts(
  category: string,
  brand: string,
  excludeSlug: string,
  model: string,
  limit: number = 4,
): Promise<Product[]> {
  const { products } = await getAllProducts();
  const others = products.filter((p) => p.slug !== excludeSlug);
  const modelPrefix = model.substring(0, 4);

  // Skor makin tinggi = makin relevan
  const score = (p: Product) => {
    if (p.category !== category) return 0;
    if (p.brand !== brand) return 1;
    return p.model.substring(0, 4) === modelPrefix ? 3 : 2;
  };

  // sort() stabil: untuk skor sama, produk terbaru tetap di depan
  return others.sort((a, b) => score(b) - score(a)).slice(0, limit);
}

// ─────────────────────────────────────────────
// getProductCategories
// ─────────────────────────────────────────────
export async function getProductCategories() {
  const { products } = await getAllProducts();

  const categoryCounts: Record<string, number> = {};
  products.forEach((product) => {
    const category = product.category || "Uncategorized";
    categoryCounts[category] = (categoryCounts[category] || 0) + 1;
  });

  return Object.entries(categoryCounts)
    .map(([category, count]) => ({
      name: category,
      slug: category.toLowerCase().replace(/\s+/g, "-"),
      count,
    }))
    .sort((a, b) => b.count - a.count);
}

// ─────────────────────────────────────────────
// getProductBySlug — di-cache per produk
// ─────────────────────────────────────────────
// cache()          : generateMetadata + page cukup 1x ambil
// unstable_cache() : disimpan antar request, tag per produk
export const getProductBySlug = cache(
  (slug: string): Promise<Product | null> =>
    unstable_cache(
      async () => {
        const response = await client.getEntries({
          content_type: "product",
          "fields.slug": slug,
          limit: 1,
        });

        if (response.items.length === 0) return null;
        return transformProduct(response.items[0], "detail");
      },
      ["product-v1", slug],
      {
        tags: [`product:${slug}`, "product-detail"],
        revalidate: CACHE_REVALIDATE,
      },
    )(),
);

// ─────────────────────────────────────────────
// getFeaturedProducts
// ─────────────────────────────────────────────
export async function getFeaturedProducts(
  limit: number = 6,
): Promise<Product[]> {
  const { products } = await getAllProducts();
  return products.filter((p: { feature: any; }) => p.feature).slice(0, limit);
}

// ─────────────────────────────────────────────
// BLOG
// ─────────────────────────────────────────────
// Daftar blog disimpan TANPA isi artikel, supaya tidak melewati batas cache 2 MB
const getBlogList = unstable_cache(
  async () => {
    const response = await client.getEntries({
      content_type: "blogPost",
      order: ["-fields.publishDate"],
      limit: 200,
    } as any);

    return response.items.map((item: any) => ({
      sys: item.sys,
      fields: { ...item.fields, content: undefined },
    }));
  },
  ["blog-list-v1"],
  { tags: ["blog"], revalidate: CACHE_REVALIDATE },
);

export async function getBlogPosts(limit: number = 10) {
  const posts = await getBlogList();
  return posts.slice(0, limit);
}

// Satu artikel (lengkap dengan isi), di-cache per slug
export const getBlogPostBySlug = cache((slug: string) =>
  unstable_cache(
    async () => {
      const response = await client.getEntries({
        content_type: "blogPost",
        "fields.slug": slug,
        limit: 1,
      } as any);

      return response.items[0] ?? null;
    },
    ["blog-post-v1", slug],
    { tags: [`blog:${slug}`, "blog-detail"], revalidate: CACHE_REVALIDATE },
  )(),
);

// ─────────────────────────────────────────────
// getPageBySlug
// ─────────────────────────────────────────────
export async function getPageBySlug(slug: string) {
  try {
    const response = await client.getEntries({
      content_type: "page",
      "fields.slug": slug,
      limit: 1,
    });

    if (response.items.length === 0) return null;
    return response.items[0];
  } catch (error) {
    console.error("Error fetching page by slug:", error);
    return null;
  }
}

// ─────────────────────────────────────────────
// SERVICES
// ─────────────────────────────────────────────
// Jumlah service sedikit: ambil semua sekali, lalu saring dari cache
const getAllServices = cache(
  unstable_cache(
    async (): Promise<Service[]> => {
      const response = await client.getEntries({
        content_type: "services",
        limit: 100,
      });

      return response.items.map(transformService);
    },
    ["services-v1"],
    { tags: ["services"], revalidate: CACHE_REVALIDATE },
  ),
);

export async function getServices(
  options: {
    limit?: number;
    featured?: boolean;
  } = {},
): Promise<Service[]> {
  let services = await getAllServices();

  if (options.featured !== undefined) {
    services = services.filter((s) => s.featured === options.featured);
  }

  return services.slice(0, options.limit || 100);
}

export async function getServiceBySlug(slug: string): Promise<Service | null> {
  const services = await getAllServices();
  return services.find((s) => s.slug === slug) ?? null;
}
// ─────────────────────────────────────────────
// TRANSFORM: Contentful entry → Service type
// ─────────────────────────────────────────────
function transformService(item: any): Service {
  const fields = item.fields || {};

  const getField = (fieldName: string, defaultValue: any = "") => {
    return fields[fieldName] ?? defaultValue;
  };

  const getImages = (images: any[]): string[] => {
    if (!Array.isArray(images)) return [];
    return images
      .filter((img) => img && img.fields && img.fields.file)
      .map((img) => `https:${img.fields.file.url}`);
  };

  return {
    id: item.sys?.id || "",
    name: fields.name || "",
    slug: fields.slug || "",
    shortDescription: fields.shortDescription || "",
    description: fields.description || "",
    images: getImages(getField("images", [])),
    features: fields.features || [],
    featured: Boolean(fields.featured || false),
    seoTitle: fields.seoTitle || "",
    seoDescription: fields.seoDescription || "",
    createdAt: item.sys?.createdAt || new Date().toISOString(),
    updatedAt: item.sys?.updatedAt || new Date().toISOString(),
  };
}
