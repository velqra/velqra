const DEMO_REVIEW_TEMPLATES = [
  {
    id: 'demo-review-1',
    user_name: 'Demo Customer 1',
    rating: 5,
    review_text: 'Demo sample: gentle texture and easy to use in a daily routine.'
  },
  {
    id: 'demo-review-2',
    user_name: 'Demo Customer 2',
    rating: 4,
    review_text: 'Demo sample: the product feels pleasant to use.'
  },
  {
    id: 'demo-review-3',
    user_name: 'Demo Customer 3',
    rating: 5,
    review_text: 'Demo sample: a nice addition to my skincare routine.'
  }
];

export const getDemoReviews = (product) => {
  const reviewCount = Number(product?.reviewsCount ?? product?.reviews_count ?? 0);
  const rating = Number(product?.rating ?? 0);
  if (!import.meta.env.DEV || reviewCount > 0 || rating > 0) return [];
  return DEMO_REVIEW_TEMPLATES.map(review => ({
    ...review,
    is_demo: true,
    is_verified_purchase: false,
    created_at: '2026-11-15T00:00:00.000Z'
  }));
};

export const getDemoReviewSummary = (product) => {
  const demoReviews = getDemoReviews(product);
  return {
    rating: demoReviews.length
      ? Math.round((demoReviews.reduce((sum, review) => sum + review.rating, 0) / demoReviews.length) * 10) / 10
      : 0,
    reviewsCount: demoReviews.length
  };
};

export const ReviewStars = ({ value, size = 'text-lg' }) => (
  <span className={`${size} whitespace-nowrap`} aria-label={`${value} out of 5 stars`}>
    {[1, 2, 3, 4, 5].map(star => (
      <span key={star} className={star <= Math.round(Number(value) || 0) ? 'text-amber-500' : 'text-slate-300'}>
        ★
      </span>
    ))}
  </span>
);
