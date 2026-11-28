const searchPage = (page: number) => ({
  page,
  totalPages: 2,
  totalResults: 40,
  results: Array.from({ length: 20 }, (_, index) => {
    const id = page * 100 + index;
    const common = {
      id,
      popularity: 1,
      voteCount: 100,
      voteAverage: 7,
      genreIds: [],
      overview: '',
      originalLanguage: 'en',
      adult: false,
    };
    return index % 2 === 0
      ? {
          ...common,
          mediaType: 'movie',
          title: `Alpha Movie ${id}`,
          originalTitle: `Alpha Movie ${id}`,
          releaseDate: '2024-01-01',
          video: false,
        }
      : {
          ...common,
          mediaType: 'tv',
          name: `Alpha Series ${id}`,
          originalName: `Alpha Series ${id}`,
          firstAirDate: '2024-01-01',
          originCountry: [],
        };
  }),
});

describe('Search results', () => {
  it('shows results for a direct TMDB ID', () => {
    cy.loginAsAdmin();
    cy.intercept('GET', '/api/v1/search?*').as('directSearch');
    cy.visit('/search?query=tmdb%3A66732');
    cy.wait('@directSearch').its('response.statusCode').should('eq', 200);
    cy.get('[data-testid=title-card]').first().trigger('mouseover');
    cy.contains('[data-testid=title-card-title]', 'Stranger Things').should(
      'exist'
    );
  });

  it('updates ranked results when more pages load and filters change', () => {
    cy.loginAsAdmin();
    cy.intercept('GET', '/api/v1/search?*', (req) => {
      req.reply(searchPage(Number(req.query.page)));
    }).as('search');
    cy.intercept('GET', '/api/v1/search/suggestions?*', { results: [] });
    cy.visit('/search?query=alpha');
    cy.wait('@search');
    cy.get('[data-testid=title-card]').should('have.length', 20);
    cy.contains('button', 'Show more matches').click();
    cy.wait('@search').its('request.query.page').should('eq', '2');
    cy.get('[data-testid=title-card]').should('have.length', 40);

    cy.contains('button', '0 Active Filters').click();
    cy.get('#smart-media-type').select('tv');
    cy.get('button[aria-label="Close panel"]').click();
    cy.get('[data-testid=title-card]').should('have.length', 20);
    cy.get('[data-testid=title-card-title]').each(($title) => {
      expect($title.text()).to.include('Alpha Series');
    });
  });
});
