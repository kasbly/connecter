import { input } from '@inquirer/prompts';
import { isUrlBase } from '../config/config.schema.js';
import type { InventoryResourceConfig } from '../config/config.types.js';

type PublicUrls = Pick<InventoryResourceConfig, 'imageUrlPrefix' | 'listingUrlOrigin'>;

function originOf(value: string | undefined): string | undefined {
  return value && isUrlBase(value) ? new URL(value).origin : undefined;
}

async function askAddress(
  message: string,
  current: string | undefined,
  isValid: (value: string) => boolean,
  invalidMessage: string,
): Promise<string | undefined> {
  const answer = await input({
    message,
    default: current,
    validate: (value) => !value.trim() || isValid(value.trim()) || invalidMessage,
  });
  // Inquirer only returns strings after validation; retain this guard for
  // non-interactive callers that bypass a prompt's validator.
  const address = typeof answer === 'string' ? answer.trim() : '';
  return isValid(address) ? address : undefined;
}

/**
 * Asks where relative photo paths and product links are served from. WordPress,
 * Magento, Django and Laravel shops commonly store paths, and photos often live
 * in a folder or on a CDN while product pages stay on the shop's own origin.
 */
export async function collectPublicUrls(options: {
  /** The saved mapping, offered back as the defaults. */
  existingInventory: InventoryResourceConfig | undefined;
  hasPhotos: boolean;
  hasListingUrls: boolean;
}): Promise<PublicUrls> {
  const { existingInventory, hasPhotos, hasListingUrls } = options;
  let imageUrlPrefix = existingInventory?.imageUrlPrefix;
  let listingUrlOrigin = existingInventory?.listingUrlOrigin;

  if (hasPhotos || hasListingUrls) console.log('\nStep 6a: Public URL addresses');
  if (hasPhotos) {
    imageUrlPrefix = await askAddress(
      'Public base address for relative photo paths, including any folder (for example https://shop.example.com/media/). Leave blank when photo URLs are already absolute:',
      imageUrlPrefix,
      isUrlBase,
      'Enter an absolute http(s) address without a query or fragment.',
    );
  }
  if (hasListingUrls) {
    listingUrlOrigin = await askAddress(
      'Public address for relative product links (for example https://shop.example.com, or https://shop.example.com/products/ when the column holds bare slugs such as blue-shirt). Leave blank when links are already absolute:',
      // The saved link address wins, so moving photos to a CDN keeps the links.
      listingUrlOrigin ?? originOf(existingInventory?.imageUrlPrefix) ?? originOf(imageUrlPrefix),
      isUrlBase,
      'Enter an absolute http(s) address without a query or fragment.',
    );
    if (!hasPhotos) imageUrlPrefix = undefined;
    // Links already fall back to the photo address's origin, but not to a folder.
    else if (
      listingUrlOrigin &&
      new URL(listingUrlOrigin).pathname === '/' &&
      originOf(listingUrlOrigin) === originOf(imageUrlPrefix)
    ) {
      listingUrlOrigin = undefined;
    }
  }

  return {
    ...(imageUrlPrefix ? { imageUrlPrefix } : {}),
    ...(listingUrlOrigin ? { listingUrlOrigin } : {}),
  };
}

/** One resolved photo address from the merchant's own rows, shown before saving. */
export function formatPhotoAddressPreview(sampleImageUrl: string | undefined): string {
  return sampleImageUrl
    ? `\nExample photo address from your data: ${sampleImageUrl}\n` +
        'Open it in a browser. If the photo does not load, rerun `npm run setup` and change the photo base address.'
    : '\nNo photo address to preview: none of the sampled listings has one that resolves.';
}

/** One resolved product link from the merchant's own rows, shown before saving. */
export function formatListingLinkPreview(sampleListingUrl: string | undefined): string {
  return sampleListingUrl
    ? `\nExample product link from your data: ${sampleListingUrl}\n` +
        'Open it in a browser. If the page does not load, rerun `npm run setup` and change the product link address.'
    : '\nNo product link to preview: none of the sampled listings has one that resolves.';
}
