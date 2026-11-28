describe('Pull To Refresh', () => {
  beforeEach(() => {
    cy.login(Cypress.expose('ADMIN_EMAIL'), Cypress.expose('ADMIN_PASSWORD'));
    cy.viewport(390, 844);
    cy.visitMobile('/');
  });

  it('reloads the current page', () => {
    cy.wait(500);
    cy.intercept({ method: 'GET', url: '/api/v1/*' }).as('apiCall');
    cy.get('.searchbar').swipe('bottom', [190, 500]);
    cy.wait('@apiCall').then((interception) => {
      assert.isNotNull(
        interception.response.body,
        'API was called and received data'
      );
    });
  });

  it('leaves touch styles unchanged when scrolling away from the top', () => {
    cy.document().then((doc) => {
      const spacer = doc.createElement('div');
      spacer.style.height = '3000px';
      doc.body.appendChild(spacer);
    });
    cy.scrollTo(0, 600);
    cy.window().its('scrollY').should('be.greaterThan', 0);
    cy.window().then((win) => {
      win.document.body.style.touchAction = 'pan-y';
      win.document.body.style.overscrollBehaviorX = 'contain';
      win.document.body.style.overscrollBehaviorY = 'none';
      win.document.documentElement.style.overscrollBehaviorY = 'contain';
      const event = new win.Event('touchstart');
      Object.defineProperty(event, 'targetTouches', {
        value: [{ screenY: 100 }],
      });
      win.dispatchEvent(event);
    });
    for (const y of [120, 140, 160, 180, 200]) {
      cy.window().then((win) => {
        const event = new win.Event('touchmove');
        Object.defineProperty(event, 'targetTouches', {
          value: [{ screenY: y }],
        });
        win.dispatchEvent(event);
      });
      cy.wait(30);
    }
    cy.window().then((win) => {
      win.dispatchEvent(new win.Event('touchend'));
      expect(win.document.body.style.touchAction).to.equal('pan-y');
      expect(win.document.body.style.overscrollBehaviorX).to.equal('contain');
      expect(win.document.body.style.overscrollBehaviorY).to.equal('none');
      expect(win.document.documentElement.style.overscrollBehaviorY).to.equal(
        'contain'
      );
    });
    cy.get('#refreshIcon').should('not.exist');
  });

  it('restores existing styles after a short pull starting at screen coordinate zero', () => {
    cy.scrollTo('top');
    cy.window().then((win) => {
      win.document.body.style.touchAction = 'pan-y';
      win.document.body.style.overscrollBehaviorX = 'contain';
      win.document.body.style.overscrollBehaviorY = 'auto';
      win.document.documentElement.style.overscrollBehaviorY = 'contain';
      const event = new win.Event('touchstart');
      Object.defineProperty(event, 'targetTouches', {
        value: [{ screenY: 0 }],
      });
      win.dispatchEvent(event);
    });
    cy.get('#refreshIcon').should('exist');
    cy.window().then((win) => {
      const event = new win.Event('touchmove');
      Object.defineProperty(event, 'targetTouches', {
        value: [{ screenY: 90 }],
      });
      win.dispatchEvent(event);
    });
    cy.get('#refreshIcon').should('have.attr', 'style').and('contain', '30px');
    cy.window().then((win) => {
      win.dispatchEvent(new win.Event('touchend'));
      expect(win.document.body.style.touchAction).to.equal('pan-y');
      expect(win.document.body.style.overscrollBehaviorX).to.equal('contain');
      expect(win.document.body.style.overscrollBehaviorY).to.equal('auto');
      expect(win.document.documentElement.style.overscrollBehaviorY).to.equal(
        'contain'
      );
    });
    cy.get('#refreshIcon').should('not.exist');
  });

  it('does not reload after a cancelled pull', () => {
    cy.scrollTo('top');
    cy.window().then((win) => {
      win['pullCancelMarker'] = true;
      const start = new win.Event('touchstart');
      Object.defineProperty(start, 'targetTouches', {
        value: [{ screenY: 100 }],
      });
      win.dispatchEvent(start);
      const move = new win.Event('touchmove');
      Object.defineProperty(move, 'targetTouches', {
        value: [{ screenY: 500 }],
      });
      win.dispatchEvent(move);
      win.dispatchEvent(new win.Event('touchcancel'));
    });
    cy.wait(1200);
    cy.window().should('have.prop', 'pullCancelMarker', true);
    cy.get('#refreshIcon').should('not.exist');
  });
});
