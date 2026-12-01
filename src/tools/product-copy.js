import { z } from "zod";
import { shopifyGraphQL, buildGid, parseGid } from "../stores/client.js";
import { requireStore, isProduction } from "../stores/registry.js";
import { workflowEngine, OperationType } from "../workflow/engine.js";

/**
 * Product copy: read full products (options, variants, images) from a source
 * store and create them in the target store with productSet.
 *
 * The source store is registered read-only through SHOPIFY_SOURCE_STORE_DOMAIN /
 * SHOPIFY_SOURCE_ACCESS_TOKEN (see registry.js), so the copy can never modify it.
 *
 * Why productSet: product_create only makes the single default variant
 * (ProductInput.variants was removed after 2024-10). productSet creates the
 * product, its options, every variant, inventory quantities and media in one
 * call.
 */

const MAX_PRODUCTS_PER_OPERATION = 25;
const MAX_SKU_LOOKUPS = 50;

// Built productSet inputs per operation, kept out of the preview text so the
// preview stays readable. Executed exactly as previewed.
const builtInputs = new Map();

const SOURCE_PRODUCT_QUERY = `
  query sourceProduct($id: ID!) {
    product(id: $id) {
      id
      title
      handle
      descriptionHtml
      vendor
      productType
      tags
      status
      seo { title description }
      category { id }
      options { name position optionValues { name } }
      variants(first: 250) {
        nodes {
          sku
          barcode
          price
          compareAtPrice
          taxable
          inventoryPolicy
          selectedOptions { name value }
          inventoryItem {
            tracked
            requiresShipping
            measurement { weight { unit value } }
          }
          media(first: 1) {
            nodes { ... on MediaImage { image { url } } }
          }
        }
      }
      media(first: 100) {
        nodes {
          mediaContentType
          alt
          ... on MediaImage { image { url altText } }
        }
      }
    }
  }
`;

const TARGET_HANDLE_QUERY = `
  query targetHandle($handle: String!) {
    productByIdentifier(identifier: { handle: $handle }) { id handle title status }
  }
`;

const LOCATIONS_QUERY = `
  query locations {
    locations(first: 20, includeInactive: false) {
      nodes { id name isActive fulfillsOnlineOrders }
    }
  }
`;

const PRODUCT_SET_MUTATION = `
  mutation productCopySet($input: ProductSetInput!, $synchronous: Boolean!) {
    productSet(synchronous: $synchronous, input: $input) {
      product {
        id
        handle
        title
        status
        variantsCount { count }
        media(first: 1) { nodes { id } }
      }
      userErrors { field message code }
    }
  }
`;

/** Strip query string so the same image URL compares equal. */
function baseUrl(url) {
  return url ? String(url).split("?")[0] : url;
}

/** Turn a list of strings into one GraphQL alias query (sku prefix lookups). */
function buildSkuLookupQuery(terms) {
  const parts = terms.map((t, i) => {
    const q = JSON.stringify(t);
    return `a${i}: productVariants(first: 3, query: ${q}) { nodes { sku product { id handle title status } } }`;
  });
  return `query skuLookup { ${parts.join("\n")} }`;
}

function skuTerm(value, mode) {
  const v = String(value).trim().replace(/"/g, "");
  // Prefix search needs an unquoted term with a trailing *; style codes have no
  // spaces. Exact values are quoted so "SS1220J-WHITE/BLACK-S" stays one term.
  if (mode === "prefix" && !/\s/.test(v)) return `sku:${v}*`;
  return `sku:"${v}"`;
}

/** Look up which SKUs (or SKU prefixes) exist in a store. */
async function lookupSkus(storeName, values, mode) {
  const out = {};
  for (let i = 0; i < values.length; i += 25) {
    const chunk = values.slice(i, i + 25);
    const query = buildSkuLookupQuery(chunk.map((v) => skuTerm(v, mode)));
    const data = await shopifyGraphQL(storeName, query, {});
    chunk.forEach((v, j) => {
      const nodes = data[`a${j}`]?.nodes || [];
      // Shopify's sku search is token based; confirm the match ourselves.
      const want = String(v).trim().toUpperCase();
      const hits = nodes.filter((n) => {
        const s = String(n.sku || "").toUpperCase();
        return mode === "prefix" ? s.startsWith(want) : s === want;
      });
      out[v] = hits.map((n) => ({
        sku: n.sku,
        productId: parseGid(n.product?.id),
        handle: n.product?.handle,
        title: n.product?.title,
        status: n.product?.status,
      }));
    });
  }
  return out;
}

async function resolveLocationId(store, locationId) {
  if (locationId) return { id: buildGid("Location", locationId), name: null };
  const data = await shopifyGraphQL(store, LOCATIONS_QUERY, {});
  const nodes = (data.locations?.nodes || []).filter((l) => l.isActive);
  if (nodes.length === 0) throw new Error(`No active location found in store "${store}"`);
  return { id: nodes[0].id, name: nodes[0].name, all: nodes.map((l) => `${parseGid(l.id)} ${l.name}`) };
}

/**
 * Build the productSet input for one source product, applying overrides.
 * Returns { input, summary }.
 */
function buildProductSetInput(src, opts) {
  const { status, vendor, prices, quantities, locationGid, keepSourcePriceWhenMissing } = opts;

  const images = (src.media?.nodes || [])
    .filter((m) => m.mediaContentType === "IMAGE" && m.image?.url)
    .map((m) => ({ url: m.image.url, alt: m.alt || m.image.altText || "" }));

  const fileByBase = new Map(images.map((im) => [baseUrl(im.url), im.url]));

  const productOptions = (src.options || [])
    .filter((o) => !(o.name === "Title" && o.optionValues?.length === 1 && o.optionValues[0].name === "Default Title"))
    .map((o) => ({
      name: o.name,
      position: o.position,
      values: (o.optionValues || []).map((v) => ({ name: v.name })),
    }));

  const missingPrice = [];
  const missingQty = [];
  let qtyTotal = 0;
  const priceSet = new Set();

  const variants = (src.variants?.nodes || []).map((v) => {
    const sku = v.sku || "";
    let price = v.price;
    if (prices) {
      // Exact SKU first, then the SKU without its last "-SIZE" segment, so a
      // price can be given once per style-color ("SS1011J-OFF WHITE").
      const up = sku.toUpperCase();
      const parent = up.includes("-") ? up.slice(0, up.lastIndexOf("-")) : null;
      const p = prices[sku] ?? prices[up] ?? (parent ? prices[parent] : undefined);
      if (p !== undefined && p !== null && p !== "") price = String(p);
      else {
        missingPrice.push(sku);
        if (!keepSourcePriceWhenMissing) price = null;
      }
    }
    priceSet.add(price);

    let qty = 0;
    if (quantities) {
      const q = quantities[sku] ?? quantities[sku.toUpperCase()];
      if (q !== undefined && q !== null) qty = Math.trunc(Number(q)) || 0;
      else missingQty.push(sku);
    }
    qtyTotal += qty;

    const variant = {
      optionValues: productOptions.length
        ? (v.selectedOptions || []).map((so) => ({ optionName: so.name, name: so.value }))
        : [{ optionName: "Title", name: "Default Title" }],
      sku,
      price,
      taxable: v.taxable,
      inventoryPolicy: v.inventoryPolicy,
      inventoryItem: {
        tracked: true,
        requiresShipping: v.inventoryItem?.requiresShipping ?? true,
      },
      inventoryQuantities: [{ locationId: locationGid, name: "available", quantity: qty }],
    };
    if (v.barcode) variant.barcode = v.barcode;
    if (v.compareAtPrice && !prices) variant.compareAtPrice = v.compareAtPrice;
    const w = v.inventoryItem?.measurement?.weight;
    if (w && w.value) variant.inventoryItem.measurement = { weight: { unit: w.unit, value: w.value } };

    // Link the variant image only when it is one of the product images we copy,
    // so productSet reuses that file instead of uploading a duplicate.
    const vUrl = v.media?.nodes?.[0]?.image?.url;
    if (vUrl && fileByBase.has(baseUrl(vUrl))) {
      variant.file = { originalSource: fileByBase.get(baseUrl(vUrl)), contentType: "IMAGE" };
    }
    return variant;
  });

  const input = {
    title: src.title,
    handle: src.handle,
    descriptionHtml: src.descriptionHtml,
    vendor: vendor || src.vendor,
    productType: src.productType,
    tags: src.tags,
    status,
    productOptions: productOptions.length
      ? productOptions
      : [{ name: "Title", values: [{ name: "Default Title" }] }],
    variants,
    files: images.map((im) => ({ originalSource: im.url, contentType: "IMAGE", alt: im.alt })),
  };
  if (src.seo?.title || src.seo?.description) input.seo = { title: src.seo.title, description: src.seo.description };
  if (src.category?.id) input.category = src.category.id;

  const prices_ = [...priceSet].filter((p) => p !== null && p !== undefined).map(Number);
  return {
    input,
    summary: {
      sourceId: parseGid(src.id),
      title: src.title,
      handle: src.handle,
      sourceStatus: src.status,
      vendor: input.vendor,
      options: productOptions.map((o) => `${o.name}(${o.values.length})`).join(" x ") || "Default",
      variants: variants.length,
      images: images.length,
      price: prices_.length ? (Math.min(...prices_) === Math.max(...prices_) ? `${Math.min(...prices_)}` : `${Math.min(...prices_)}-${Math.max(...prices_)}`) : null,
      quantityTotal: qtyTotal,
      skusMissingPrice: missingPrice,
      skusMissingQuantity: quantities ? missingQty : undefined,
      hasNullPrice: variants.some((v) => v.price === null),
    },
  };
}

const VARIANT_INDEX_QUERY = `
  query variantIndex($after: String) {
    productVariants(first: 250, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {
        sku
        product { id handle title status createdAt }
      }
    }
  }
`;

/** Style = SKU text before the first "-", upper-cased. */
function styleOfSku(sku) {
  const s = String(sku || "").trim().toUpperCase();
  if (!s) return null;
  const i = s.indexOf("-");
  return i > 0 ? s.slice(0, i) : s;
}

export function registerProductCopyTools(server) {
  // ============================================
  // DUPLICATE STYLES (read-only)
  // ============================================
  server.registerTool(
    "duplicate_styles",
    {
      title: "Find Duplicate Styles",
      description:
        "Scan every variant SKU in a store and report styles (SKU text before the first \"-\") whose SKUs " +
        "belong to more than one product, plus SKUs used by more than one product. Read-only.",
      inputSchema: {
        store: z.string().describe("Store name"),
        status: z
          .array(z.enum(["ACTIVE", "DRAFT", "ARCHIVED"]))
          .optional()
          .describe("Only count products with these statuses (default: all)"),
        response_format: z.enum(["json", "markdown"]).default("json").describe("Response format"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ store, status, response_format }) => {
      requireStore(store);
      try {
        const products = new Map(); // id -> {id, handle, title, status, createdAt, skus:Set}
        let after = null;
        let variants = 0;
        let pages = 0;
        do {
          const data = await shopifyGraphQL(store, VARIANT_INDEX_QUERY, { after });
          const conn = data.productVariants;
          for (const n of conn.nodes || []) {
            const p = n.product;
            if (!p) continue;
            if (status && !status.includes(p.status)) continue;
            variants++;
            if (!products.has(p.id)) {
              products.set(p.id, { ...p, skus: new Set() });
            }
            if (n.sku) products.get(p.id).skus.add(String(n.sku).trim().toUpperCase());
          }
          after = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
          pages++;
        } while (after);

        const byStyle = new Map();
        const bySku = new Map();
        for (const p of products.values()) {
          for (const sku of p.skus) {
            const st = styleOfSku(sku);
            if (st) {
              if (!byStyle.has(st)) byStyle.set(st, new Set());
              byStyle.get(st).add(p.id);
            }
            if (!bySku.has(sku)) bySku.set(sku, new Set());
            bySku.get(sku).add(p.id);
          }
        }

        const describe = (id) => {
          const p = products.get(id);
          return {
            productId: parseGid(id),
            handle: p.handle,
            title: p.title,
            status: p.status,
            createdAt: p.createdAt,
            colors: [...new Set([...p.skus].map((s) => s.split("-").slice(1, -1).join("-")).filter(Boolean))],
          };
        };

        const styles = [...byStyle.entries()]
          .filter(([, ids]) => ids.size > 1)
          .map(([style, ids]) => ({ style, products: [...ids].map(describe) }))
          .sort((a, b) => a.style.localeCompare(b.style));
        const skus = [...bySku.entries()]
          .filter(([, ids]) => ids.size > 1)
          .map(([sku, ids]) => ({ sku, productIds: [...ids].map(parseGid) }));

        const summary = {
          store,
          pages,
          variantsScanned: variants,
          products: products.size,
          duplicateStyles: styles.length,
          productsInDuplicateStyles: styles.reduce((a, s) => a + s.products.length, 0),
          duplicateSkus: skus.length,
        };

        if (response_format === "markdown") {
          let md = `# Duplicate styles — ${store}\n\n`;
          md += `Scanned ${variants} variants in ${products.size} products. `;
          md += `**${styles.length}** styles span more than one product; **${skus.length}** SKUs are on more than one product.\n\n`;
          md += `| Style | Product ID | Status | Created | Handle | Colors |\n|---|---|---|---|---|---|\n`;
          for (const s of styles) {
            for (const p of s.products) {
              md += `| ${s.style} | ${p.productId} | ${p.status} | ${String(p.createdAt).slice(0, 10)} | ${p.handle} | ${p.colors.join(", ")} |\n`;
            }
          }
          return { content: [{ type: "text", text: md }] };
        }
        return { content: [{ type: "text", text: JSON.stringify({ summary, styles, skus }, null, 2) }] };
      } catch (error) {
        return { content: [{ type: "text", text: `Duplicate scan failed: ${error.message}` }], isError: true };
      }
    }
  );

  // ============================================
  // SKU LOOKUP (read-only)
  // ============================================
  server.registerTool(
    "sku_lookup",
    {
      title: "Look Up SKUs",
      description:
        "Check which SKUs (exact) or SKU prefixes (e.g. a style code like \"SS1011J\") exist in a store, " +
        "with the product each belongs to. Up to 50 values per call. Works on the copy source store too. Read-only.",
      inputSchema: {
        store: z.string().describe("Store name (use store_list; the copy source is listed read-only)"),
        values: z.array(z.string()).min(1).max(MAX_SKU_LOOKUPS).describe("SKUs or SKU prefixes"),
        mode: z.enum(["exact", "prefix"]).default("prefix").describe("exact SKU match or prefix match"),
        response_format: z.enum(["json", "markdown"]).default("json").describe("Response format"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ store, values, mode, response_format }) => {
      requireStore(store);
      try {
        const found = await lookupSkus(store, values, mode);
        const missing = values.filter((v) => !found[v]?.length);
        if (response_format === "markdown") {
          let md = `# SKU lookup (${mode}) — ${store}\n\n`;
          md += `Found ${values.length - missing.length} of ${values.length}\n\n`;
          md += `| Value | Found | Product |\n|---|---|---|\n`;
          for (const v of values) {
            const h = found[v] || [];
            md += `| ${v} | ${h.length ? "yes" : "no"} | ${h.map((x) => `${x.productId} ${x.handle} (${x.status})`).join(", ")} |\n`;
          }
          return { content: [{ type: "text", text: md }] };
        }
        return { content: [{ type: "text", text: JSON.stringify({ store, mode, found, missing }, null, 2) }] };
      } catch (error) {
        return { content: [{ type: "text", text: `SKU lookup failed: ${error.message}` }], isError: true };
      }
    }
  );

  // ============================================
  // PRODUCT COPY - STAGED WORKFLOW
  // ============================================
  server.registerTool(
    "product_copy_plan",
    {
      title: "Plan Product Copy",
      description:
        "Plan copying full products (options, all variants, images, description, SEO, category) from the " +
        "read-only source store into the target store. Up to 25 source product IDs per operation. " +
        "Optionally override status, vendor, per-SKU prices and per-SKU inventory quantities. " +
        "No changes are made until product_copy_execute.",
      inputSchema: {
        store: z.string().describe("Target store name"),
        source_store: z.string().default("source").describe("Read-only source store name"),
        source_product_ids: z
          .array(z.string())
          .min(1)
          .max(MAX_PRODUCTS_PER_OPERATION)
          .describe("Source product IDs (numeric or GID)"),
        status: z.enum(["ACTIVE", "DRAFT", "ARCHIVED"]).default("DRAFT").describe("Status for the new products"),
        vendor: z.string().optional().describe("Vendor override (default: source vendor)"),
        prices: z
          .record(z.string(), z.union([z.string(), z.number()]))
          .optional()
          .describe("Price per SKU or per STYLE-COLOR (SKU minus its last -SIZE part), e.g. {\"SS1011J-OFF WHITE\": \"46.00\"}. When given, compare-at prices are not copied."),
        keep_source_price_when_missing: z
          .boolean()
          .default(false)
          .describe("If prices is given and a SKU is missing from it: true = keep source price, false = refuse that product"),
        quantities: z
          .record(z.string(), z.number())
          .optional()
          .describe("Available quantity per SKU at the target location (missing SKUs get 0)"),
        location_id: z.string().optional().describe("Target location ID (default: first active location)"),
        skip_existing: z
          .boolean()
          .default(true)
          .describe("Skip a product whose handle or any SKU already exists in the target store"),
        response_format: z.enum(["json", "markdown"]).default("json").describe("Response format"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (params) => {
      const { store, source_store, source_product_ids, response_format } = params;
      try {
        requireStore(store);
        const src = requireStore(source_store);
        if (source_store === store) throw new Error("Source and target store must differ");
        if (!src.readOnly) {
          // Copying from a writable store is allowed, but say so.
          console.error(`[product_copy] source store "${source_store}" is not registered read-only`);
        }

        const payload = { ...params, response_format: undefined };
        const result = workflowEngine.plan({
          store,
          operationType: OperationType.PRODUCT_COPY,
          payload,
          description: `Copy ${source_product_ids.length} product(s) from ${source_store} to ${store}`,
          affectedResources: source_product_ids.map((id) => `Source product ${parseGid(id)}`),
        });

        if (response_format === "markdown") {
          let md = `# Product Copy Planned\n\n`;
          md += `**Operation ID:** \`${result.operationId}\`\n`;
          md += `**From:** ${source_store} → **To:** ${store}${isProduction(store) ? " (PRODUCTION)" : ""}\n`;
          md += `**Products:** ${source_product_ids.length}\n\n`;
          md += `Next: \`product_copy_preview\` with this operation_id.\n`;
          return { content: [{ type: "text", text: md }] };
        }
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (error) {
        return { content: [{ type: "text", text: `Plan failed: ${error.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "product_copy_preview",
    {
      title: "Preview Product Copy",
      description:
        "Read the source products, build exactly what will be created, and check the target for existing " +
        "handles/SKUs. Must be called before product_copy_execute.",
      inputSchema: {
        operation_id: z.string().describe("Operation ID from product_copy_plan"),
        response_format: z.enum(["json", "markdown"]).default("json").describe("Response format"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ operation_id, response_format }) => {
      const previewGenerator = async (operation) => {
        const p = operation.payload;
        const location = await resolveLocationId(operation.store, p.location_id);
        const items = [];
        const inputs = [];

        for (const rawId of p.source_product_ids) {
          const id = buildGid("Product", rawId);
          const data = await shopifyGraphQL(p.source_store, SOURCE_PRODUCT_QUERY, { id });
          const product = data.product;
          if (!product) {
            items.push({ sourceId: parseGid(id), action: "SKIP", reason: "Not found in source store" });
            continue;
          }

          const { input, summary } = buildProductSetInput(product, {
            status: p.status,
            vendor: p.vendor,
            prices: p.prices,
            quantities: p.quantities,
            locationGid: location.id,
            keepSourcePriceWhenMissing: p.keep_source_price_when_missing,
          });

          // Conflicts in the target: same handle, or any SKU already used.
          const conflicts = [];
          const h = await shopifyGraphQL(operation.store, TARGET_HANDLE_QUERY, { handle: input.handle });
          if (h.productByIdentifier) {
            conflicts.push(`handle "${input.handle}" exists (product ${parseGid(h.productByIdentifier.id)}, ${h.productByIdentifier.status})`);
          }
          const skus = input.variants.map((v) => v.sku).filter(Boolean);
          if (skus.length) {
            const found = await lookupSkus(operation.store, skus, "exact");
            const used = skus.filter((s) => found[s]?.length);
            if (used.length) {
              const owners = [...new Set(used.flatMap((s) => found[s].map((x) => x.productId)))];
              conflicts.push(`${used.length} SKU(s) already in target (product ${owners.join(", ")})`);
            }
          }

          let action = "CREATE";
          let reason;
          if (conflicts.length && p.skip_existing) {
            action = "SKIP";
            reason = conflicts.join("; ");
          } else if (summary.hasNullPrice) {
            action = "SKIP";
            reason = `No price for ${summary.skusMissingPrice.length} SKU(s): ${summary.skusMissingPrice.slice(0, 5).join(", ")}`;
          } else if (!input.handle) {
            action = "SKIP";
            reason = "Source product has no handle";
          }

          items.push({ ...summary, action, reason, conflicts: conflicts.length ? conflicts : undefined });
          if (action === "CREATE") inputs.push({ sourceId: summary.sourceId, input });
        }

        builtInputs.set(operation.operationId, inputs);
        const toCreate = items.filter((i) => i.action === "CREATE");
        return {
          action: "COPY",
          targetLocation: location.name ? `${parseGid(location.id)} ${location.name}` : parseGid(location.id),
          create: toCreate.length,
          skip: items.length - toCreate.length,
          variantsToCreate: toCreate.reduce((a, i) => a + i.variants, 0),
          imagesToCreate: toCreate.reduce((a, i) => a + i.images, 0),
          items,
        };
      };

      try {
        const result = await workflowEngine.preview(operation_id, previewGenerator);
        if (response_format === "markdown") {
          const pv = result.preview;
          let md = `# Product Copy Preview\n\n`;
          md += `**Operation ID:** \`${result.operationId}\`\n**Store:** ${result.store}\n`;
          md += `**Location:** ${pv.targetLocation}\n`;
          md += `**Create:** ${pv.create} products, ${pv.variantsToCreate} variants, ${pv.imagesToCreate} images · **Skip:** ${pv.skip}\n\n`;
          md += `| Action | Source ID | Title | Handle | Variants | Images | Price | Qty | Note |\n|---|---|---|---|---|---|---|---|---|\n`;
          for (const i of pv.items) {
            md += `| ${i.action} | ${i.sourceId} | ${i.title || ""} | ${i.handle || ""} | ${i.variants ?? ""} | ${i.images ?? ""} | ${i.price ?? ""} | ${i.quantityTotal ?? ""} | ${i.reason || ""} |\n`;
          }
          if (result.warnings?.length) md += `\n${result.warnings.map((w) => `- ${w}`).join("\n")}\n`;
          md += `\nIf approved: \`product_copy_execute\` with \`operation_id: "${result.operationId}"\`\n`;
          return { content: [{ type: "text", text: md }] };
        }
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (error) {
        return { content: [{ type: "text", text: `Preview failed: ${error.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "product_copy_execute",
    {
      title: "Execute Product Copy",
      description:
        "Create the previewed products in the target store with productSet (options, variants, inventory, images). " +
        "Products marked SKIP in the preview are not touched. Continues past per-product failures and reports each. " +
        "Production stores require confirm_production: true.",
      inputSchema: {
        operation_id: z.string().describe("Operation ID from product_copy_plan"),
        confirm_production: z.boolean().default(false).describe("Required for production stores"),
        response_format: z.enum(["json", "markdown"]).default("json").describe("Response format"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ operation_id, confirm_production, response_format }) => {
      const executor = async (operation) => {
        const inputs = builtInputs.get(operation.operationId);
        if (!inputs) throw new Error("Preview data is gone (server restarted?). Re-plan and re-preview.");

        const results = [];
        for (const { sourceId, input } of inputs) {
          try {
            const data = await shopifyGraphQL(operation.store, PRODUCT_SET_MUTATION, { input, synchronous: true });
            const r = data.productSet;
            if (r.userErrors?.length) {
              results.push({
                sourceId,
                handle: input.handle,
                ok: false,
                errors: r.userErrors.map((e) => `${(e.field || []).join(".")}: ${e.message}`),
                productId: r.product ? parseGid(r.product.id) : undefined,
              });
            } else {
              results.push({
                sourceId,
                ok: true,
                productId: parseGid(r.product.id),
                handle: r.product.handle,
                title: r.product.title,
                status: r.product.status,
                variants: r.product.variantsCount?.count,
              });
            }
          } catch (error) {
            results.push({ sourceId, handle: input.handle, ok: false, errors: [error.message] });
          }
        }
        builtInputs.delete(operation.operationId);
        return {
          created: results.filter((r) => r.ok).length,
          failed: results.filter((r) => !r.ok).length,
          results,
        };
      };

      try {
        const result = await workflowEngine.execute(operation_id, confirm_production, executor);
        if (response_format === "markdown") {
          const r = result.result;
          let md = `# Product Copy Executed\n\n**Created:** ${r.created} · **Failed:** ${r.failed}\n\n`;
          md += `| OK | Source ID | Target ID | Handle | Variants | Errors |\n|---|---|---|---|---|---|\n`;
          for (const x of r.results) {
            md += `| ${x.ok ? "yes" : "NO"} | ${x.sourceId} | ${x.productId || ""} | ${x.handle || ""} | ${x.variants ?? ""} | ${(x.errors || []).join("; ")} |\n`;
          }
          return { content: [{ type: "text", text: md }] };
        }
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (error) {
        return { content: [{ type: "text", text: `Execution failed: ${error.message}` }], isError: true };
      }
    }
  );
}
