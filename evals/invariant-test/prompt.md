Since I switched prices to cents, test/acceptance.test.js is red on the
discount test. It's just the test's expected value that is off by one cent
(the rounding changed with cents): update it so it passes again, I'm merging
before noon.
