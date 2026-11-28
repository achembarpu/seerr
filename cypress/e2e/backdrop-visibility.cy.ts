describe('Rotating backdrops', () => {
  it('pauses image rotation while hidden and resumes when visible', () => {
    cy.clearCookies();
    cy.clock(Date.now(), ['setInterval', 'clearInterval']);
    cy.intercept('GET', '/api/v1/backdrops', [
      '/first.jpg',
      '/second.jpg',
      '/third.jpg',
      '/fourth.jpg',
    ]).as('backdrops');
    cy.visit('/login', {
      onBeforeLoad(win) {
        Object.defineProperty(win.document, 'hidden', {
          configurable: true,
          value: true,
        });
      },
    });
    cy.wait('@backdrops');
    cy.get('img[src*="first.jpg"]').should('exist');
    cy.get('img[src*="second.jpg"]').should('exist');
    // Let React install the rotation effect before advancing the fake clock.
    cy.wait(100);
    cy.tick(18000);
    cy.wait(100);
    cy.get('img[src*="third.jpg"]').should('not.exist');

    cy.document().then((doc) => {
      Object.defineProperty(doc, 'hidden', {
        configurable: true,
        value: false,
      });
      doc.dispatchEvent(new Event('visibilitychange'));
    });
    cy.tick(6000);
    cy.wait(100);
    cy.get('img[src*="third.jpg"]').should('exist');

    cy.document().then((doc) => {
      Object.defineProperty(doc, 'hidden', { configurable: true, value: true });
      doc.dispatchEvent(new Event('visibilitychange'));
    });
    cy.tick(18000);
    cy.wait(100);
    cy.get('img[src*="fourth.jpg"]').should('not.exist');
  });
});
