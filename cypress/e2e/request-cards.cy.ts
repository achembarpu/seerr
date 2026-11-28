const requestDetailUrl = /\/api\/v1\/request\/\d+$/;

describe('Recent request cards', () => {
  beforeEach(() => {
    cy.loginAsAdmin();
    cy.viewport(1280, 800);
    cy.intercept('GET', '/api/v1/settings/discover', [
      { id: 1, type: 2, enabled: true, isBuiltIn: true, order: 0 },
    ]);
  });

  it('renders list data without fetching each request again', () => {
    cy.fixture('requests.json').then((requests) => {
      cy.intercept('GET', '/api/v1/request?*', requests).as('requests');
      cy.intercept('GET', requestDetailUrl, { statusCode: 500 }).as('detail');
      cy.visit('/');
      cy.wait('@requests');
      cy.contains('[data-testid=request-card]', 'Minions: The Rise of Gru')
        .find('img')
        .first()
        .should('have.attr', 'src')
        .and('include', '/w780/');
      cy.get('@detail.all').should('have.length', 0);
    });
  });

  it('stops polling after a download leaves the queue', () => {
    cy.clock(Date.now(), ['setTimeout', 'clearTimeout']);
    cy.fixture('requests.json').then((fixture) => {
      const requests = Cypress._.cloneDeep(fixture);
      requests.results = requests.results.slice(0, 1);
      requests.results[0].media.downloadStatus = [
        {
          mediaType: 'movie',
          externalId: 1,
          size: 1000,
          sizeLeft: 500,
          status: 'downloading',
          timeLeft: '00:10:00',
          estimatedCompletionTime: '2099-01-01T00:00:00.000Z',
          title: 'Minions: The Rise of Gru',
          downloadId: 'download-1',
        },
      ];
      const finished = Cypress._.cloneDeep(requests.results[0]);
      finished.media.downloadStatus = [];
      cy.intercept('GET', '/api/v1/request?*', requests).as('requests');
      cy.intercept('GET', requestDetailUrl, finished).as('detail');
      cy.visit('/');
      cy.wait('@requests');
      cy.contains('[data-testid=request-card]', 'Minions: The Rise of Gru');
      cy.get('@detail.all').should('have.length', 0);
      cy.tick(15000);
      cy.wait('@detail');
      cy.tick(45000);
      cy.get('@detail.all').should('have.length', 1);
    });
  });

  it('polls only visible downloads and refreshes a card when it returns', () => {
    cy.clock(Date.now(), ['setTimeout', 'clearTimeout', 'Date']);
    cy.fixture('requests.json').then((fixture) => {
      const requests = Cypress._.cloneDeep(fixture);
      requests.results = Array.from({ length: 8 }, (_, index) => {
        const item = Cypress._.cloneDeep(fixture.results[0]);
        item.id = 101 + index;
        item.media.downloadStatus = [
          {
            mediaType: 'movie',
            externalId: 1,
            size: 1000,
            sizeLeft: 500,
            status: 'downloading',
            timeLeft: '00:10:00',
            estimatedCompletionTime: '2099-01-01T00:00:00.000Z',
            title: 'Minions: The Rise of Gru',
            downloadId: 'download-1',
          },
        ];
        return item;
      });
      cy.intercept('GET', '/api/v1/request?*', requests).as('requests');
      cy.intercept('GET', requestDetailUrl, (req) => {
        const id = Number(req.url.split('/').pop());
        req.reply(requests.results.find((item) => item.id === id));
      }).as('detail');
      cy.visit('/');
      cy.wait('@requests');
      cy.contains('[data-testid=request-card]', 'Minions: The Rise of Gru');
      cy.tick(15000);
      cy.wait('@detail');
      cy.wait(300);
      cy.get('@detail.all').then((calls) => {
        expect(
          calls.some((call) => call.request.url.endsWith('/108'))
        ).to.equal(false);
      });

      cy.get('[data-testid=media-slider] .hide-scrollbar').scrollTo('right');
      cy.wait(300);
      cy.tick(15000);
      cy.get('@detail.all').should((calls) => {
        expect(
          calls.some((call) => call.request.url.endsWith('/108'))
        ).to.equal(true);
      });

      cy.tick(3000);
      cy.get('[data-testid=media-slider] .hide-scrollbar').scrollTo('left');
      cy.wait(300);
      cy.get('@detail.all').then((calls) => {
        const before = calls.filter((call) =>
          call.request.url.endsWith('/108')
        ).length;
        cy.tick(30000);
        cy.wait(300);
        cy.get('@detail.all').then((laterCalls) => {
          expect(
            laterCalls.filter((call) => call.request.url.endsWith('/108'))
              .length
          ).to.equal(before);
        });
        cy.then(() => {
          requests.results[7].media.downloadStatus = [];
        });
        cy.get('[data-testid=media-slider] .hide-scrollbar').scrollTo('right');
        cy.wait(300);
        cy.get('@detail.all').should((laterCalls) => {
          expect(
            laterCalls.filter((call) => call.request.url.endsWith('/108'))
              .length
          ).to.equal(before + 1);
        });
        cy.tick(45000);
        cy.get('@detail.all').then((laterCalls) => {
          expect(
            laterCalls.filter((call) => call.request.url.endsWith('/108'))
              .length
          ).to.equal(before + 1);
        });
      });
    });
  });

  it('updates the card when its parent list refreshes', () => {
    cy.clock(Date.now(), ['setTimeout', 'clearTimeout', 'Date']);
    cy.fixture('requests.json').then((fixture) => {
      let requests = Cypress._.cloneDeep(fixture);
      requests.results = requests.results.slice(0, 1);
      cy.intercept('GET', '/api/v1/request?*', (req) => req.reply(requests)).as(
        'requests'
      );
      cy.intercept('GET', requestDetailUrl, { statusCode: 500 }).as('detail');
      cy.visit('/');
      cy.wait('@requests');
      cy.contains('[data-testid=request-card]', 'Minions: The Rise of Gru');

      cy.then(() => {
        requests = Cypress._.cloneDeep(requests);
        requests.results[0].status = 3;
      });
      cy.tick(6000);
      cy.window().then((win) => win.dispatchEvent(new win.Event('focus')));
      cy.tick(1);
      cy.wait('@requests');
      cy.contains('[data-testid=request-card]', 'Minions: The Rise of Gru')
        .contains('Declined')
        .should('be.visible');
      cy.get('@detail.all').should('have.length', 0);
    });
  });
});
