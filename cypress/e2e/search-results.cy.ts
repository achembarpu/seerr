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

  it('only warms and queries Smart Search from its Discover page', () => {
    cy.viewport(1280, 900);
    cy.loginAsAdmin();
    cy.intercept('GET', '/api/v1/settings/public', (req) => {
      delete req.headers['if-none-match'];
      delete req.headers['if-modified-since'];
      req.continue((res) => {
        res.body.smartSearch = true;
      });
    }).as('settings');
    cy.intercept(
      { method: 'GET', pathname: '/api/v1/search' },
      searchPage(1)
    ).as('titleSearch');
    cy.intercept(
      { method: 'GET', pathname: '/api/v1/search/suggestions' },
      { results: [] }
    ).as('titleSuggestions');
    cy.intercept('POST', '/api/v1/search/smart/warmup', { statusCode: 202 }).as(
      'warmup'
    );
    cy.intercept(
      { method: 'GET', pathname: '/api/v1/search/smart' },
      {
        enabled: true,
        ready: true,
        inferredFormat: 'movie',
        results: [searchPage(1).results[0]],
      }
    ).as('smartSearch');

    cy.visit('/search?query=alpha');
    cy.wait('@settings');
    cy.wait(['@titleSearch', '@titleSuggestions']);
    cy.contains('button', 'Smart search').should('not.exist');
    cy.get('@warmup.all').should('have.length', 0);
    cy.get('@smartSearch.all').should('have.length', 0);

    cy.get('[data-testid=sidebar-menu-smart-search]').click();
    cy.location('pathname').should('eq', '/discover/smart-search');
    cy.wait('@warmup');
    cy.get('@smartSearch.all').should('have.length', 0);
    cy.get('#smart-search-field').type('cozy animated movie{enter}');
    cy.wait('@smartSearch')
      .its('request.query.query')
      .should('eq', 'cozy animated movie');
    cy.location('search').should('contain', 'query=cozy');
    cy.get('[data-testid=title-card]').should('have.length', 1);
    cy.get('[aria-label="Remove inferred filter: Movies"]').click();
    cy.wait('@smartSearch')
      .its('request.query.inferMediaType')
      .should('eq', 'false');
    cy.get('@warmup.all').should('have.length', 1);
    cy.get('@titleSearch.all').should('have.length', 1);
    cy.get('@titleSuggestions.all').should('have.length', 1);

    cy.get('#search_field')
      .should('have.value', '')
      .type('cozy animated movie');
    cy.location('pathname').should('eq', '/search');
    cy.wait(['@titleSearch', '@titleSuggestions']);
    cy.get('@smartSearch.all').should('have.length', 2);
    cy.get('@warmup.all').should('have.length', 1);
  });
});
