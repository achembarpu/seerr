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

  it('waits for regular search typing and flushes once on Enter', () => {
    cy.loginAsAdmin();
    cy.intercept(
      { method: 'GET', pathname: '/api/v1/search' },
      searchPage(1)
    ).as('titleSearch');
    cy.intercept(
      { method: 'GET', pathname: '/api/v1/search/suggestions' },
      { results: [] }
    ).as('suggestions');

    cy.visit('/search?query=alpha');
    cy.wait(['@titleSearch', '@suggestions']);
    cy.clock(Date.now(), ['setTimeout', 'clearTimeout']);
    cy.get('#search_field').clear().type('Po');
    cy.tick(200);
    cy.get('#search_field').type('nyo');
    cy.tick(299);
    cy.get('@titleSearch.all').should('have.length', 1);
    cy.get('@suggestions.all').should('have.length', 1);
    cy.tick(1);
    cy.wait('@titleSearch').its('request.query.query').should('eq', 'Ponyo');
    cy.wait('@suggestions');

    cy.get('#search_field').clear().type('Totoro{enter}');
    cy.wait('@titleSearch').its('request.query.query').should('eq', 'Totoro');
    cy.wait('@suggestions');
    cy.tick(600);
    cy.get('@titleSearch.all').should('have.length', 3);
    cy.get('@suggestions.all').should('have.length', 3);

    cy.get('#search_field').trigger('compositionstart');
    cy.get('#search_field').clear().type('魔女');
    cy.tick(600);
    cy.get('@titleSearch.all').should('have.length', 3);
    cy.get('#search_field').trigger('compositionend');
    cy.tick(300);
    cy.wait('@titleSearch').its('request.query.query').should('eq', '魔女');
    cy.wait('@suggestions');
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
    cy.intercept('POST', '/api/v1/search/smart/warmup', { statusCode: 204 }).as(
      'warmup'
    );
    cy.intercept({ method: 'GET', pathname: '/api/v1/search/smart' }, (req) => {
      req.reply({
        enabled: true,
        ready: true,
        inferredFilters:
          String(req.query.ignoreInferred ?? '')
            .split(',')
            .includes('mediaType') || req.query.mediaType
            ? {}
            : { mediaType: 'short' },
        results: [searchPage(1).results[0]],
      });
    }).as('smartSearch');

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
    cy.clock(Date.now(), ['setTimeout', 'clearTimeout']);
    cy.get('#smart-search-field').type('cozy animated');
    cy.tick(200);
    cy.get('#smart-search-field').type(' short films');
    cy.tick(299);
    cy.get('@smartSearch.all').should('have.length', 0);
    cy.tick(1);
    cy.wait('@smartSearch')
      .its('request.query.query')
      .should('eq', 'cozy animated short films');
    cy.location('search').should('contain', 'query=cozy');
    cy.get('[data-testid=title-card]').should('have.length', 1);
    cy.get('#smart-search-field').type('{enter}');
    cy.tick(300);
    cy.get('@smartSearch.all').should('have.length', 1);
    cy.clock().then((clock) => clock.restore());

    cy.contains('button', '1 Active Filter').click();
    cy.get('#smart-media-type').should('have.value', 'short');
    cy.get('#smart-genre').select('16');
    cy.wait('@smartSearch').then(({ request }) => {
      expect(request.query.genre).to.equal('16');
      expect(request.query).not.to.have.property('mediaType');
    });
    cy.get('#smart-media-type').should('have.value', 'short');
    cy.get('#smart-media-type').select('movie');
    cy.wait('@smartSearch')
      .its('request.query.mediaType')
      .should('eq', 'movie');
    cy.get('#smart-media-type').select('short');
    cy.wait('@smartSearch')
      .its('request.query.mediaType')
      .should('eq', 'short');
    cy.contains('button', 'Clear Active Filters').click();
    cy.wait('@smartSearch')
      .its('request.query.ignoreInferred')
      .should('contain', 'mediaType');
    cy.get('#smart-media-type').should('have.value', '');
    cy.get('button[aria-label="Close panel"]').click();
    cy.contains('button', '0 Active Filters').should('be.visible');

    cy.clock(Date.now(), ['setTimeout', 'clearTimeout']);
    cy.get('#smart-search-field').clear().type('space adventure');
    cy.get('form[aria-label="Smart Search"]')
      .contains('button', 'Search')
      .click();
    cy.wait('@smartSearch')
      .its('request.query.query')
      .should('eq', 'space adventure');
    cy.tick(600);
    cy.get('@smartSearch.all').should('have.length', 6);
    cy.clock().then((clock) => clock.restore());
    cy.get('@warmup.all').should('have.length', 1);
    cy.get('@titleSearch.all').should('have.length', 1);
    cy.get('@titleSuggestions.all').should('have.length', 1);

    cy.get('#search_field')
      .should('have.value', '')
      .type('cozy animated movie');
    cy.location('pathname').should('eq', '/search');
    cy.wait(['@titleSearch', '@titleSuggestions']);
    cy.get('@smartSearch.all').should('have.length', 6);
    cy.get('@warmup.all').should('have.length', 1);
  });

  it('fills editable genre, language, release years and media type without a second search', () => {
    cy.viewport(1280, 900);
    cy.loginAsAdmin();
    cy.intercept('GET', '/api/v1/settings/public', (req) => {
      delete req.headers['if-none-match'];
      delete req.headers['if-modified-since'];
      req.continue((res) => {
        res.body.smartSearch = true;
      });
    });
    cy.intercept('POST', '/api/v1/search/smart/warmup', { statusCode: 204 });
    cy.intercept('GET', '/api/v1/languages', [
      { iso_639_1: 'en', english_name: 'English' },
      { iso_639_1: 'ja', english_name: 'Japanese' },
    ]);
    cy.intercept({ method: 'GET', pathname: '/api/v1/search/smart' }, (req) => {
      const expected = {
        mediaType: 'movie',
        genre: 16,
        originalLanguage: 'ja',
        yearFrom: 1990,
        yearTo: 1999,
      };
      const ignored = String(req.query.ignoreInferred ?? '').split(',');
      if (req.query.yearFrom === '1994') req.alias = 'editedYear';
      req.reply({
        enabled: true,
        ready: true,
        inferredFilters: Object.fromEntries(
          Object.entries(expected).filter(
            ([key]) => !req.query[key] && !ignored.includes(key)
          )
        ),
        results: [],
      });
    }).as('smartSearch');

    cy.visit('/discover/smart-search?query=90s%20Japanese%20animated%20movies');
    cy.wait('@smartSearch');
    cy.contains('button', '5 Active Filters').click();
    cy.get('#smart-media-type').should('have.value', 'movie');
    cy.get('#smart-genre').should('have.value', '16');
    cy.contains('.react-select__multi-value', 'Japanese').should('be.visible');
    cy.contains('label', 'From').find('input').should('have.value', '1990');
    cy.contains('label', 'To').find('input').should('have.value', '1999');
    cy.get('@smartSearch.all').should('have.length', 1);

    cy.get('#smart-genre').select('');
    cy.wait('@smartSearch').then(({ request }) => {
      expect(request.query.ignoreInferred).to.equal('genre');
      expect(request.query).not.to.have.property('originalLanguage');
    });
    cy.get('#smart-genre').should('have.value', '');
    cy.contains('label', 'From').find('input').clear().type('1994');
    cy.wait('@editedYear').its('request.query.yearFrom').should('eq', '1994');
    cy.contains('label', 'To').find('input').should('have.value', '1999');
    cy.contains('.react-select__multi-value', 'Japanese').should('be.visible');
  });

  it('shows model warmup and searches only the latest query after readiness', () => {
    cy.loginAsAdmin();
    cy.intercept('GET', '/api/v1/settings/public', (req) => {
      delete req.headers['if-none-match'];
      delete req.headers['if-modified-since'];
      req.continue((res) => {
        res.body.smartSearch = true;
      });
    });
    let finishWarmup: (() => void) | undefined;
    cy.intercept('POST', '/api/v1/search/smart/warmup', (req) => {
      return new Cypress.Promise<void>((resolve) => {
        finishWarmup = () => {
          req.reply({ statusCode: 204 });
          resolve();
        };
      });
    }).as('warmup');
    cy.intercept(
      { method: 'GET', pathname: '/api/v1/search/smart' },
      { enabled: true, ready: true, results: [searchPage(1).results[0]] }
    ).as('smartSearch');

    cy.visit('/discover/smart-search?query=old');
    cy.contains('[role="status"]', 'Warming up Smart Search').should(
      'be.visible'
    );
    cy.get('#smart-search-field').clear().type('cozy animated movie{enter}');
    cy.location('search').should('contain', 'query=cozy');
    cy.get('@smartSearch.all').should('have.length', 0);
    cy.contains('No matches found.').should('not.exist');
    cy.wrap(null).should(() => expect(finishWarmup).to.be.a('function'));
    cy.then(() => finishWarmup?.());
    cy.wait('@warmup');
    cy.wait('@smartSearch')
      .its('request.query.query')
      .should('eq', 'cozy animated movie');
    cy.get('[data-testid=title-card]').should('have.length', 1);
    cy.contains('[role="status"]', 'Warming up Smart Search').should(
      'not.exist'
    );
    cy.get('@smartSearch.all').should('have.length', 1);
  });

  it('restarts warmup when an idle model has unloaded on the page', () => {
    cy.loginAsAdmin();
    cy.intercept('GET', '/api/v1/settings/public', (req) => {
      delete req.headers['if-none-match'];
      delete req.headers['if-modified-since'];
      req.continue((res) => {
        res.body.smartSearch = true;
      });
    });
    let warmups = 0;
    let finishWarmup: (() => void) | undefined;
    cy.intercept('POST', '/api/v1/search/smart/warmup', (req) => {
      if (++warmups === 1) {
        req.reply({ statusCode: 204 });
        return;
      }
      return new Cypress.Promise<void>((resolve) => {
        finishWarmup = () => {
          req.reply({ statusCode: 204 });
          resolve();
        };
      });
    }).as('warmup');
    let searches = 0;
    cy.intercept({ method: 'GET', pathname: '/api/v1/search/smart' }, (req) => {
      req.reply(
        ++searches === 1
          ? { statusCode: 202, body: { enabled: true, warming: true } }
          : { enabled: true, ready: true, results: [searchPage(1).results[0]] }
      );
    }).as('smartSearch');

    cy.visit('/discover/smart-search');
    cy.wait('@warmup');
    cy.get('#smart-search-field').type('cozy animated movie{enter}');
    cy.wait('@smartSearch').its('response.statusCode').should('eq', 202);
    cy.contains('[role="status"]', 'Warming up Smart Search').should(
      'be.visible'
    );
    cy.wrap(null).should(() => expect(finishWarmup).to.be.a('function'));
    cy.then(() => finishWarmup?.());
    cy.wait('@warmup');
    cy.wait('@smartSearch')
      .its('request.query.query')
      .should('eq', 'cozy animated movie');
    cy.get('[data-testid=title-card]').should('have.length', 1);
    cy.get('@smartSearch.all').should('have.length', 2);
    cy.get('@warmup.all').should('have.length', 2);
  });
});
