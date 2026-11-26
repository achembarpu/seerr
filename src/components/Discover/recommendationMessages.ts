import defineMessages from '@app/utils/defineMessages';

const recommendationMessages = defineMessages('components.Discover', {
  noRecommendationSeeds:
    'Recommendations will appear as Seerr indexes titles from your library and requests.',
  noVisibleRecommendations:
    'No recommendations match your visibility settings.',
  recommendationsUnavailable:
    'Recommendations couldn’t load. Please try again later.',
  recommendationsDisabled: 'Turn on Smart Search to see recommendations.',
});

export default recommendationMessages;
