import { NextRequest, NextResponse } from "next/server";
import { revalidateTag } from "next/cache";

export async function POST(request: NextRequest) {
  const secret = process.env.CONTENTFUL_REVALIDATE_SECRET;

  // Tolak kalau kunci belum diset atau tidak cocok
  if (!secret || request.headers.get("x-revalidate-secret") !== secret) {
    return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
  }

  const body = await request.json().catch(() => null);
  const contentType = body?.sys?.contentType?.sys?.id;

  if (!contentType) {
    return NextResponse.json({ message: "Invalid payload" }, { status: 400 });
  }

  // Publish: fields.slug = { "<locale>": "nama-slug" }
  // Unpublish / delete: payload tidak membawa fields
  const slug = Object.values(body.fields?.slug ?? {})[0];
  let tags: string[];

  if (contentType === "product") {
    tags = ["products", slug ? `product:${slug}` : "product-detail"];
  } else if (contentType === "blogPost") {
    tags = ["blog", slug ? `blog:${slug}` : "blog-detail"];
  } else if (contentType === "services") {
    tags = ["services"];
  } else {
    return NextResponse.json({ revalidated: false, contentType });
  }
  tags.forEach((tag) => revalidateTag(tag));

  return NextResponse.json({ revalidated: true, tags });
}
