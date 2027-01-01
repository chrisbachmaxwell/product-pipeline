# Verified eBay item specifics

## Accessory checks

Publish All and the editor check the same product subject, manufacturer, available identifiers and category. A compatible camera or flash can rank ahead of the accessory in eBay suggestions. The app tries one narrower search when needed and still requires a matching eBay leaf. Saved values remain in place. If the displayed product and its identifiers differ, check the physical item and correct the source before publishing.

- Canon documents the [EF-EOS R mount adapter](https://www.usa.canon.com/shop/p/mount-adapter-ef-eos-r), [EF12 II extension tube](https://www.canon.co.uk/store/canon-extension-tube-ef-12-ii/9198A001/) and [ST-E3-RT radio transmitter](https://www.canon.co.uk/cameras/speedlite-transmitter-st-e3-rt/). The [original transmitter identifier](https://www.barcodelookup.com/013803142488) differs from the V2.
- The [DJI Mic Mini manual](https://dl.djicdn.com/downloads/DJI_Mic_Mini/20251230/DJI_Mic_Mini_User_Manual_EN.pdf#page=11) describes the wearable clip. Check the [one-person edition](https://www.pictureline.com/products/dji-mic-mini-1-person-wireless-mic-system) before selecting its microphone form factor. [Sigma](https://www.sigma-global.com/en/accessories/usb-dock-ud01/) identifies the Canon EF USB dock by its barcode. The bellows and teleconverter each require a matching statement in Key Features or Specifications.
- A draft belongs to the Shopify variant. After a SKU correction, a saved MPN equal to the old SKU's part is replaced with the current part. Any other saved identifier stays in review. The review message names the brand, part number, barcode or saved value to check.
- Check the [Ninja V monitor](https://www.filmtools.com/atomos-ninja-v-5-4kp60-monitor-recorder-83561.html) against the [five-inch accessory kit](https://www.adorama.com/atomos-5-inch-accessory-kit-shinobi-ninja-monitors-version-ii/p/atomacckt4). The kit part number cannot identify a monitor.
- [Lens evidence](../src/server/lens-source-facts.ts) includes manufacturer and retail sources for specific Tamron and Sigma editions. The reviewed Mamiya 55mm front-ring photograph identifies a [manual Sekor C](https://kamerastore.com/products/mamiya-55mm-f2-8-sekor-c-mamiya-645). Removing or changing the referenced image prevents the unit-specific suggestion.


## Preparing a listing

Open the item in **Listings**. Check the Shopify SKU, the selected eBay leaf category and the **Item specifics** section in the local draft. A matching model supplies candidates such as series, screen size, resolution, supported battery type and features. Each line in a multi-value field represents one value. Save and review the draft before publishing.

- Shopify supplies the exact variant, vendor, barcode and unit description. ProductPipeline compares the unmodified SKU and derives the manufacturer part using the store's unit suffix convention. Only lookup keys normalize punctuation and known display/open-box suffixes. The listing SKU stays unchanged.
- The [reviewed model records](../src/server/photo-model-data.ts) cite manufacturer specifications and supporting retail identifiers. Match a valid UPC/EAN or a known part number and corroborate it with title, brand, category, generation, kit and mount. UPC-A and the equivalent zero-prefixed EAN-13 compare equally. A UPC missing its leading zero still has to pass its check digit. A title alone cannot select a catalog entry.
- A product outside the reviewed set can still use a clear Shopify title and structured specifications. Check the warning for gaps. Unverified optional specifics stay blank. If identifiers conflict, check the actual unit, correct the source or draft as appropriate and refresh before publishing. A missing required field, conflicting identity or unreadable category rules stops the create.
- Saved operator fields take precedence. An explicit unit label or a charger in the Shopify description's **Includes** list is stronger evidence than retail packaging. The reader uses the unit record carried in Shopify. It does not connect to a separate Bench system. A USB cable does not establish charger inclusion. Neither a model match nor a kit UPC establishes accessories, warranty or shutter count.
- The live [eBay category rules](https://developer.ebay.com/api-docs/commerce/taxonomy/resources/category_tree/methods/getItemAspectsForCategory) control field names, allowed values, length, dependencies and the number of values. The small suggestion list in the editor is only a preview. New listing creates keep catalog content import disabled. There is no automatic acceptance of Seller Hub suggestions or AI fallback.
- The single-item and Publish All paths save the same category-checked data in a local revision. An old draft can require a refresh. Both preflight and dispatch check the approved revision against fresh evidence. Changes require another revision and approval. No model lookup changes price, quantity, condition, identifiers or offer terms.

## Automatic product research

Both **Listings** and **Publish all ready** check missing model fields during new draft preparation. The app checks the reviewed model references and Shopify facts first, then looks for additional hardware details in the [eBay US Catalog](https://developer.ebay.com/api-docs/commerce/catalog/overview.html). The search uses a checked UPC/EAN or the part before the used-unit suffix. It sends no unit SKU, buyer data, description or title to this search. A unique summary must agree with the product detail, the selected category, brand, model and title. Conflicting editions, kits, mounts and identifiers are excluded.

Catalog fields can include model, type, supported batteries, resolution, dimensions, compatible brand and optics. Saved edits and known unit facts take priority. The category filter checks every proposed value. The draft note names the catalog product and the fields it contributed. Missing required fields stay in review if access fails, the match is ambiguous, or no evidence supports them. Verify condition, shutter count, included accessories and warranty on the actual item. The app never imports catalog descriptions or pictures. It saves the selected specifics in the local revision before preflight. Neither dispatch nor reconciliation repeats the product search.

The reader uses the existing eBay user read token with inventory scope. It only issues US Catalog search and exact numeric product GETs, rejects redirects and paged or ambiguous results, and caches positive matches for six hours and unavailable results for two minutes. It does not need a new seller grant or a separate AI key.

### Reference products

- [Canon RF 70–200mm F2.8 L IS USM](https://www.usa.canon.com/shop/p/rf70-200mm-f2-8-l-is-usm) and [EF 70–200mm f/4L IS USM](https://www.usa.canon.com/support/p/ef-70-200mm-f-4l-is-usm) have different mounts, apertures and filters. The RF Z and EF II are separate editions.
- The [Mamiya M645 instructions](https://www.cameramanuals.org/mamiya_pdf/mamiya_m645.pdf#page=7) and [1000S instructions](https://www.cameramanuals.org/mamiya_pdf/mamiya_m_645_1000s.pdf#page=7) document the 6 × 4.5 cm SLR bodies and interchangeable finders. The camera title and film-frame features distinguish a kit from the [separate PD Prism Finder](https://www.cameramanuals.org/mamiya_pdf/mamiya_m645.pdf#page=44). The finder needs specific compatibility evidence. No film insert or finder edition is assumed.

## When Publish All reports missing specifics

**Required by eBay** means the draft check stopped before sending a listing. The sync banner groups products with the same missing fields. Open each product's **Item specifics** for its own requirements.

1. Check the eBay category and Shopify title. For cameras, include the manufacturer, body model, generation and camera type. A kit such as `Nikon D3100 DSLR w/ 18-55mm Lens` uses the body model `D3100`. The unit number, lens, recording resolution and SKU cannot substitute for the model.
2. For lenses, check the focal length, mount, focus mechanism and maximum aperture. The importer can read individual rows such as `Nikon F mount`, `Hyper Sonic Motor autofocus` and `f/1.8 maximum aperture` in a **Key Features** or **Specifications** list. A focal range supports Zoom. Text in a condition report about testing zoom or autofocus cannot establish either property.
3. If information is still missing, enter verified values in the draft. Keep manual choices consistent with the selected category. Check conflicts against the actual unit. Save, review, then publish. The next Publish All run checks these fields again.

## Checking a publish

Only a fresh, uniquely bound active eBay listing with the approved item specifics on both Trading GetItem and the Inventory item counts as verified. Order within a multi-value field may differ. The check accepts extra unrelated fields. An approved Brand or MPN missing from a read's specifics can be confirmed only by the same read's exact product identifier (L161). A conflicting identifier or explicit field always blocks verification. The CLI reports fixed field labels, source and reason in `specificsDifferences`. Unknown field names are redacted. A catalog value can explain a conflict but cannot erase it. A returned listing number binds the subsequent verification to the same offer and listing. A mismatch or unavailable read leaves the attempt open for reconciliation.

When a listing may be live, check the exact SKU and listing number in Seller Hub first. Compare the saved values with the approved draft. Avoid clearing the offer or publishing a second copy. Use the existing [create reconciliation procedure](LISTING_LIFECYCLE_DISPATCH.md#outcomes-and-recovery) for a delayed read. A repeat verification issues no listing writes. The number of suggestions shown in Seller Hub is not evidence of the saved fields.

## Existing listings and backfill preview

Run the bundled example after building the project. It uses a **synthetic** Sony RX100 VII listing and category snapshot. No credentials are needed.

```sh
node dist/photo-specifics-audit/index.js --snapshot src/photo-specifics-audit/example.json
```

The input holds up to 100 rows with exact SKU and listing ID, Shopify identity and unit facts, current eBay specifics and the raw taxonomy for the category. Use redacted fixture data only in the repository. An operator with authorized read access can instead provide one to ten exact SKUs to the built CLI in the configured runtime.

```sh
node dist/photo-specifics-audit/index.js --live --sku "$EXACT_SKU"
```

The live preview captures a fresh catalog and checks individual active listings in sequence. Ambiguous records, changed SKUs, incomplete coverage, conflicting identifiers and inconsistent provider reads return **review**. Each eligible row shows only missing additions, notes and the model reference. The report never exports the full description. Keep live reports private.

Both modes are read-only. There is no apply flag. The preview never creates a draft or changes listings, offers, prices, inventory or orders. Applying any backfill would require separate authorization and fresh per-listing checks.

## Extending coverage

Add an exact edition with manufacturer URLs, known part numbers, validated regional barcodes, distinctive aliases, category IDs and only intrinsic model facts. Separate kits, mount variants and generations. Include tests for neighboring versions and negative cases. Do not derive box contents from a retail product page. Verify the next approved publish against the saved listing in Seller Hub.
