export const SITE_ORIGIN = 'https://velqra.co';

const setMetaContent = (attribute, key, content) => {
  let element = document.head.querySelector(`meta[${attribute}="${key}"]`);
  if (!element) {
    element = document.createElement('meta');
    element.setAttribute(attribute, key);
    document.head.appendChild(element);
  }
  element.setAttribute('content', content);
};

export const updatePageSeo = ({
  title,
  description,
  canonicalPath,
  image = '/velqra-logo.png',
  imageAlt = 'VELQRA botanical skincare',
  robots = 'index, follow',
  type = 'website',
  structuredData
}) => {
  const canonicalUrl = new URL(canonicalPath, SITE_ORIGIN).href;
  const imageUrl = new URL(image, SITE_ORIGIN).href;

  document.title = title;
  setMetaContent('name', 'description', description);
  setMetaContent('name', 'robots', robots);
  setMetaContent('property', 'og:type', type);
  setMetaContent('property', 'og:title', title);
  setMetaContent('property', 'og:description', description);
  setMetaContent('property', 'og:url', canonicalUrl);
  setMetaContent('property', 'og:image', imageUrl);
  setMetaContent('property', 'og:image:alt', imageAlt);
  setMetaContent('name', 'twitter:title', title);
  setMetaContent('name', 'twitter:description', description);
  setMetaContent('name', 'twitter:image', imageUrl);
  setMetaContent('name', 'twitter:image:alt', imageAlt);

  let canonicalLink = document.head.querySelector('link[rel="canonical"]');
  if (!canonicalLink) {
    canonicalLink = document.createElement('link');
    canonicalLink.rel = 'canonical';
    document.head.appendChild(canonicalLink);
  }
  canonicalLink.href = canonicalUrl;

  const existingStructuredData = document.getElementById('velqra-page-jsonld');
  if (!structuredData) {
    existingStructuredData?.remove();
    return;
  }

  const script = existingStructuredData || document.createElement('script');
  script.id = 'velqra-page-jsonld';
  script.type = 'application/ld+json';
  script.textContent = JSON.stringify(structuredData);
  if (!existingStructuredData) document.head.appendChild(script);
};
