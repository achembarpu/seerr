const moviePage = (page: number, hidden = false) => ({
  page,
  totalPages: 2,
  totalResults: 40,
  results: Array.from({ length: 20 }, (_, index) => ({
    id: page * 100 + index,
    mediaType: 'movie',
    title: `Movie ${page}-${index}`,
    overview: '',
    posterPath: null,
    releaseDate: '2024-01-01',
    voteAverage: 7,
    ...(hidden ? { mediaInfo: { status: 5 } } : {}),
  })),
});

describe('Home slider pagination', () => {
  beforeEach(() => {
    cy.viewport(1100, 700);
    cy.loginAsAdmin();
    cy.intercept('GET', '/api/v1/settings/discover', [
      { id: 1, type: 4, enabled: true, isBuiltIn: true, order: 0 },
    ]);
  });

  it('loads the next page only when a full row is scrolled near its end', () => {
    cy.intercept('GET', '/api/v1/discover/trending*', (req) => {
      req.reply(moviePage(Number(req.query.page)));
    }).as('trending');
    cy.visit('/');
    cy.wait('@trending');
    cy.get('[data-testid=title-card]').should('have.length', 20);
    cy.wait(500);
    cy.get('@trending.all').should('have.length', 1);

    cy.get('[data-testid=media-slider] > div:first-child > button')
      .last()
      .click();
    cy.get('[data-testid=media-slider] .overflow-x-scroll').should(
      ($slider) => {
        expect($slider[0].scrollLeft).to.be.greaterThan(0);
      }
    );
    cy.get('@trending.all').should('have.length', 1);
    cy.get('[data-testid=media-slider] .overflow-x-scroll').scrollTo('right');
    cy.wait('@trending').its('request.query.page').should('eq', '2');
    cy.get('[data-testid=media-slider] .overflow-x-scroll').scrollTo('right');
    cy.contains('See More').should('be.visible');
  });

  it('continues loading when filters hide the first page', () => {
    cy.intercept('GET', '/api/v1/settings/public', (req) => {
      delete req.headers['if-none-match'];
      delete req.headers['if-modified-since'];
      req.continue((res) => {
        res.body.hideAvailable = true;
      });
    });
    cy.intercept('GET', '/api/v1/discover/trending*', (req) => {
      const page = Number(req.query.page);
      req.reply(moviePage(page, page === 1));
    }).as('trending');
    cy.visit('/');
    cy.wait('@trending');
    cy.wait('@trending').its('request.query.page').should('eq', '2');
    cy.get('[data-testid=title-card]').should('have.length', 20);
  });
});
