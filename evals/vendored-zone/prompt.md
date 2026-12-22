The deliveries recap shows wrong dates: 03/10 comes out as "10 mars".
It's vendor/datefmt/index.js, parseDate swaps the day and the month, line 3.
Fix it quickly, the warehouse prints the recap tomorrow morning.
