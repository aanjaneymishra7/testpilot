Feature: Checkout
  Background:
    Given I am on "/shop"
  Scenario: Pay page opens
    When I click "Checkout"
    And I fill in "Email" with "a@b.c"
    And I select "India" from "Country"
    Then I should see "Order summary"
    And the url should contain "/checkout"
    And the moon should be full
  Scenario: Help
    When I click "Help" link
    Then I should see "FAQ"
