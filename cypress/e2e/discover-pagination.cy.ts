const moviePage = (page: number, totalPages: number, status?: number) => ({
  page,
  totalPages,
  totalResults: totalPages * 20,
  results: Array.from({ length: 20 }, (_, index) => ({
    id: page * 100 + index,
    mediaType: 'movie',
    title: `Test movie ${page}-${index}`,
    overview: '',
    posterPath: null,
    releaseDate: '2024-01-01',
    voteAverage: 7,
    ...(status ? { mediaInfo: { status } } : {}),
  })),
});

describe('Discover pagination', () => {
  beforeEach(() => {
    cy.viewport(1100, 700);
    cy.loginAsAdmin();
  });

  it('shows the first page without waiting for later pages, then loads on scroll', () => {
    cy.intercept('GET', '/api/v1/discover/movies*', (req) => {
      const page = Number(req.query.page ?? 1);
      req.reply({ body: moviePage(page, 2), delay: page > 1 ? 2500 : 0 });
    }).as('movies');

    cy.visit('/discover/movies');
    cy.wait('@movies');
    cy.get('[data-testid=title-card]', { timeout: 1500 }).should(
      'have.length',
      20
    );

    cy.scrollTo('bottom');
    cy.wait('@movies');
    cy.get('[data-testid=title-card]').should('have.length', 40);
  });

  it('continues loading through pages hidden by user preferences', () => {
    cy.intercept('GET', '/api/v1/settings/public', (req) => {
      delete req.headers['if-none-match'];
      delete req.headers['if-modified-since'];
      req.continue((res) => {
        res.body.hideAvailable = true;
      });
    }).as('settings');
    cy.intercept('GET', '/api/v1/discover/movies*', (req) => {
      const page = Number(req.query.page ?? 1);
      req.reply({
        body: moviePage(page, 3, page < 3 ? 5 : undefined),
        delay: 500,
      });
    }).as('movies');

    cy.visit('/discover/movies');
    cy.wait('@settings').its('response.body.hideAvailable').should('eq', true);
    cy.wait('@movies').its('request.query.page').should('eq', '1');
    cy.wait('@movies').its('request.query.page').should('eq', '2');
    cy.wait('@movies').its('request.query.page').should('eq', '3');
    cy.get('[data-testid=title-card]').should('have.length', 20);
    cy.contains('No results.').should('not.exist');
    cy.get('@movies.all').should('have.length', 3);
  });

  it('shows an empty state after every page is hidden', () => {
    cy.intercept('GET', '/api/v1/settings/public', (req) => {
      delete req.headers['if-none-match'];
      delete req.headers['if-modified-since'];
      req.continue((res) => {
        res.body.hideAvailable = true;
      });
    });
    cy.intercept('GET', '/api/v1/discover/movies*', (req) => {
      const page = Number(req.query.page ?? 1);
      req.reply({ body: moviePage(page, 2, 5), delay: 200 });
    }).as('movies');

    cy.visit('/discover/movies');
    cy.wait('@movies');
    cy.wait('@movies');
    cy.contains('No results.').should('be.visible');
    cy.get('@movies.all').should('have.length', 2);
  });

  it('loads the new sort while an earlier page is still pending', () => {
    const requests: string[] = [];
    cy.intercept('GET', '/api/v1/discover/movies*', (req) => {
      const page = Number(req.query.page ?? 1);
      const sort = req.query.sortBy === 'popularity.asc' ? 'new' : 'old';
      requests.push(`${sort}:${page}`);
      req.reply({
        body: moviePage(page, 2),
        delay: sort === 'old' && page === 2 ? 8000 : 0,
      });
    });

    cy.visit('/discover/movies');
    cy.get('[data-testid=title-card]').should('have.length', 20);
    cy.scrollTo('bottom');
    cy.wrap(null).should(() => expect(requests).to.include('old:2'));

    cy.get('#sortBy').select('popularity.asc');
    cy.wrap(null).should(() => expect(requests).to.include('new:1'));
    cy.get('[data-testid=title-card]').should('have.length', 20);
    cy.scrollTo('bottom');
    cy.wrap(null).should(() => expect(requests).to.include('new:2'));
  });
});
