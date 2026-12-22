//
// Note: This example test is leveraging the Mocha test framework.
// Please refer to their documentation on https://mochajs.org/ for help.
//

// The module 'assert' provides assertion methods from node
import * as assert from 'assert';

// You can import and use all API from the 'vscode' module
// as well as import your extension to test it
import { extendSelection } from '../../selection';

// Defines a Mocha test suite to group tests of similar kind together
suite('extendSelection Tests', () => {
    test('selects complete calls containing strings ending in escaped backslashes', () => {
        for (const text of [
            String.raw`print(
  "a\\", 1
)
next_call()`,
            String.raw`print("a\\",
  1
)
next_call()`,
            String.raw`print(
  'a\\\\', 1
)
next_call()`,
        ]) {
            const lines = text.split('\n');
            for (let line = 0; line <= 2; line++) {
                assert.deepStrictEqual(
                    extendSelection(line, (i) => lines[i], lines.length),
                    {
                        startLine: 0,
                        endLine: 2,
                    },
                );
            }
            assert.deepStrictEqual(
                extendSelection(3, (i) => lines[i], lines.length),
                {
                    startLine: 3,
                    endLine: 3,
                },
            );
        }
    });

    test('Selecting multi-line {} bracketed expression', () => {
        const doc = `
        function (x) {
            y = x
            y
        }
        `.split('\n');
        function f(i: number) {
            return doc[i];
        }
        assert.strictEqual(extendSelection(1, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(1, f, doc.length).endLine, 4);
        assert.strictEqual(extendSelection(2, f, doc.length).startLine, 2);
        assert.strictEqual(extendSelection(2, f, doc.length).endLine, 2);
        assert.strictEqual(extendSelection(3, f, doc.length).startLine, 3);
        assert.strictEqual(extendSelection(3, f, doc.length).endLine, 3);
        assert.strictEqual(extendSelection(4, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(4, f, doc.length).endLine, 4);
    });

    test('Selecting two-line () bracketed expression', () => {
        const doc = `
        a = list(x = 1,
            y = 2)
        `.split('\n');
        function f(i: number) {
            return doc[i];
        }
        assert.strictEqual(extendSelection(1, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(1, f, doc.length).endLine, 2);
        assert.strictEqual(extendSelection(2, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(2, f, doc.length).endLine, 2);
    });

    test('Selecting three-line () bracketed expression', () => {
        const doc = `
        a = list(x = 1,
            y = 2,
            z = 3)
        `.split('\n');
        function f(i: number) {
            return doc[i];
        }
        assert.strictEqual(extendSelection(1, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(1, f, doc.length).endLine, 3);
        assert.strictEqual(extendSelection(2, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(2, f, doc.length).endLine, 3);
        assert.strictEqual(extendSelection(3, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(3, f, doc.length).endLine, 3);
    });

    test('Selecting two-line piped expression', () => {
        const doc = `
        1 + 1 %>%
            print()
        `.split('\n');
        function f(i: number) {
            return doc[i];
        }
        assert.strictEqual(extendSelection(1, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(1, f, doc.length).endLine, 2);
        assert.strictEqual(extendSelection(2, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(2, f, doc.length).endLine, 2);
    });

    test('Selecting two-line piped expression with gap', () => {
        const doc = `
        1 + 1 %>%

            print()
        `.split('\n');
        function f(i: number) {
            return doc[i];
        }
        assert.strictEqual(extendSelection(1, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(1, f, doc.length).endLine, 3);
        assert.strictEqual(extendSelection(2, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(2, f, doc.length).endLine, 3);
        assert.strictEqual(extendSelection(3, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(3, f, doc.length).endLine, 3);
    });

    test('Selecting three-line piped expression', () => {
        const doc = `
        1 + 1 %>%
            sum() %>%
            print()
        `.split('\n');
        function f(i: number) {
            return doc[i];
        }
        assert.strictEqual(extendSelection(1, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(1, f, doc.length).endLine, 3);
        assert.strictEqual(extendSelection(2, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(2, f, doc.length).endLine, 3);
        assert.strictEqual(extendSelection(3, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(3, f, doc.length).endLine, 3);
    });

    test('Selecting nested bracketed expression with brackets on different lines', () => {
        const doc = `
        (
            c(
                2
            )
        )
        `.split('\n');
        function f(i: number) {
            return doc[i];
        }
        assert.strictEqual(extendSelection(1, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(1, f, doc.length).endLine, 5);
        assert.strictEqual(extendSelection(2, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(2, f, doc.length).endLine, 5);
        assert.strictEqual(extendSelection(3, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(3, f, doc.length).endLine, 5);
        assert.strictEqual(extendSelection(4, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(4, f, doc.length).endLine, 5);
        assert.strictEqual(extendSelection(5, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(5, f, doc.length).endLine, 5);
    });

    test('Selecting nested bracketed expression with brackets on same line', () => {
        const doc = `
        {
            c(
                2
            )}
        `.split('\n');
        function f(i: number) {
            return doc[i];
        }
        assert.strictEqual(extendSelection(1, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(1, f, doc.length).endLine, 4);
        assert.strictEqual(extendSelection(2, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(2, f, doc.length).endLine, 4);
        assert.strictEqual(extendSelection(3, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(3, f, doc.length).endLine, 4);
        assert.strictEqual(extendSelection(4, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(4, f, doc.length).endLine, 4);
    });

    test('Selecting brackets and pipes', () => {
        const doc = `
        {
            1
        } %>%
            c(
                2
            )
        `.split('\n');
        function f(i: number) {
            return doc[i];
        }
        assert.strictEqual(extendSelection(1, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(1, f, doc.length).endLine, 6);
        assert.strictEqual(extendSelection(2, f, doc.length).startLine, 2);
        assert.strictEqual(extendSelection(2, f, doc.length).endLine, 2);
        assert.strictEqual(extendSelection(3, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(3, f, doc.length).endLine, 6);
        assert.strictEqual(extendSelection(4, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(4, f, doc.length).endLine, 6);
        assert.strictEqual(extendSelection(5, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(5, f, doc.length).endLine, 6);
        assert.strictEqual(extendSelection(6, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(6, f, doc.length).endLine, 6);

        const doc2 = `
        {
            1
        } %>%

            c(
                2
            )
        `.split('\n');
        function f2(i: number) {
            return doc2[i];
        }
        assert.strictEqual(extendSelection(1, f2, doc2.length).startLine, 0);
        assert.strictEqual(extendSelection(1, f2, doc2.length).endLine, 7);
        assert.strictEqual(extendSelection(2, f2, doc2.length).startLine, 2);
        assert.strictEqual(extendSelection(2, f2, doc2.length).endLine, 2);
        assert.strictEqual(extendSelection(3, f2, doc2.length).startLine, 0);
        assert.strictEqual(extendSelection(3, f2, doc2.length).endLine, 7);
        assert.strictEqual(extendSelection(4, f2, doc2.length).startLine, 0);
        assert.strictEqual(extendSelection(4, f2, doc2.length).endLine, 7);
        assert.strictEqual(extendSelection(5, f2, doc2.length).startLine, 0);
        assert.strictEqual(extendSelection(5, f2, doc2.length).endLine, 7);
        assert.strictEqual(extendSelection(6, f2, doc2.length).startLine, 0);
        assert.strictEqual(extendSelection(6, f2, doc2.length).endLine, 7);
        assert.strictEqual(extendSelection(7, f2, doc2.length).startLine, 0);
        assert.strictEqual(extendSelection(7, f2, doc2.length).endLine, 7);
    });

    test('Selecting large RStudio comparison', () => {
        const doc = `
        if (TRUE) {              #  1. RStudio sends lines 1-17; vscode-R sends 1-17
                                 #  2. RStudio sends lines 2-4; vscode-R sends 2-4
          a = data.frame(x = 2,  #  3. RStudio sends lines 2-4; vscode-R sends 3-4
            y = 3)               #  4. RStudio sends lines 2-4; vscode-R sends 3-4
          print(                 #  5. RStudio sends lines 5-15; vscode-R sends 5-15
            a[                   #  6. RStudio sends lines 5-15; vscode-R sends 5-15
              if (TRUE) {        #  7. RStudio sends lines 7-13; vscode-R sends 7-13
                {                #  8. RStudio sends lines 8-12; vscode-R sends 8-12
                  (              #  9. RStudio sends lines 9-11; vscode-R sends 9-11
                    1            # 10. RStudio sends lines 9-11; vscode-R sends 9-11
                  )              # 11. RStudio sends lines 9-11; vscode-R sends 9-11
                }                # 12. RStudio sends lines 8-12; vscode-R sends 8-12
              }                  # 13. RStudio sends lines 5-15; vscode-R sends 7-13
              ]                  # 14. RStudio sends lines 5-15; vscode-R sends 5-15
          )                      # 15. RStudio sends lines 5-15; vscode-R sends 5-15
                                 # 16. RStudio sends lines 16-17; vscode-R sends 1-17
        }                        # 17. RStudio sends lines 1-17; vscode-R sends 1-17
        `.split('\n');
        function f(i: number) {
            return doc[i];
        }
        assert.strictEqual(extendSelection(1, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(1, f, doc.length).endLine, 17);
        assert.strictEqual(extendSelection(2, f, doc.length).startLine, 2);
        assert.strictEqual(extendSelection(2, f, doc.length).endLine, 4);
        assert.strictEqual(extendSelection(3, f, doc.length).startLine, 2);
        assert.strictEqual(extendSelection(3, f, doc.length).endLine, 4);
        assert.strictEqual(extendSelection(4, f, doc.length).startLine, 2);
        assert.strictEqual(extendSelection(4, f, doc.length).endLine, 4);
        assert.strictEqual(extendSelection(5, f, doc.length).startLine, 5);
        assert.strictEqual(extendSelection(5, f, doc.length).endLine, 15);
        assert.strictEqual(extendSelection(6, f, doc.length).startLine, 5);
        assert.strictEqual(extendSelection(6, f, doc.length).endLine, 15);
        assert.strictEqual(extendSelection(7, f, doc.length).startLine, 7);
        assert.strictEqual(extendSelection(7, f, doc.length).endLine, 13);
        assert.strictEqual(extendSelection(8, f, doc.length).startLine, 8);
        assert.strictEqual(extendSelection(8, f, doc.length).endLine, 12);
        assert.strictEqual(extendSelection(9, f, doc.length).startLine, 9);
        assert.strictEqual(extendSelection(9, f, doc.length).endLine, 11);
        assert.strictEqual(extendSelection(10, f, doc.length).startLine, 9);
        assert.strictEqual(extendSelection(10, f, doc.length).endLine, 11);
        assert.strictEqual(extendSelection(11, f, doc.length).startLine, 9);
        assert.strictEqual(extendSelection(11, f, doc.length).endLine, 11);
        assert.strictEqual(extendSelection(12, f, doc.length).startLine, 8);
        assert.strictEqual(extendSelection(12, f, doc.length).endLine, 12);
        assert.strictEqual(extendSelection(13, f, doc.length).startLine, 7);
        assert.strictEqual(extendSelection(13, f, doc.length).endLine, 13);
        assert.strictEqual(extendSelection(14, f, doc.length).startLine, 5);
        assert.strictEqual(extendSelection(14, f, doc.length).endLine, 15);
        assert.strictEqual(extendSelection(15, f, doc.length).startLine, 5);
        assert.strictEqual(extendSelection(15, f, doc.length).endLine, 15);
        assert.strictEqual(extendSelection(16, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(16, f, doc.length).endLine, 17);
        assert.strictEqual(extendSelection(17, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(17, f, doc.length).endLine, 17);
    });

    test('Selecting block with missing opening bracket', () => {
        const doc = `
            1
        } %>%
            c(
                2
            )
        `.split('\n');
        function f(i: number) {
            return doc[i];
        }
        assert.strictEqual(extendSelection(1, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(1, f, doc.length).endLine, 1);
        assert.strictEqual(extendSelection(2, f, doc.length).startLine, 2);
        assert.strictEqual(extendSelection(2, f, doc.length).endLine, 2);
        assert.strictEqual(extendSelection(3, f, doc.length).startLine, 3);
        assert.strictEqual(extendSelection(3, f, doc.length).endLine, 3);
        assert.strictEqual(extendSelection(4, f, doc.length).startLine, 4);
        assert.strictEqual(extendSelection(4, f, doc.length).endLine, 4);
        assert.strictEqual(extendSelection(5, f, doc.length).startLine, 5);
        assert.strictEqual(extendSelection(5, f, doc.length).endLine, 5);
    });

    test('Selecting block with missing closing bracket', () => {
        const doc = `
            c(
                2
        `.split('\n');
        function f(i: number) {
            return doc[i];
        }
        assert.strictEqual(extendSelection(1, f, doc.length).startLine, 1);
        assert.strictEqual(extendSelection(1, f, doc.length).endLine, 1);
        assert.strictEqual(extendSelection(2, f, doc.length).startLine, 2);
        assert.strictEqual(extendSelection(2, f, doc.length).endLine, 2);
    });

    test('Selecting block with missing closing bracket and gap', () => {
        const doc = `
            c(
                2

        `.split('\n');
        function f(i: number) {
            return doc[i];
        }
        assert.strictEqual(extendSelection(1, f, doc.length).startLine, 1);
        assert.strictEqual(extendSelection(1, f, doc.length).endLine, 1);
        assert.strictEqual(extendSelection(2, f, doc.length).startLine, 2);
        assert.strictEqual(extendSelection(2, f, doc.length).endLine, 2);
        assert.strictEqual(extendSelection(3, f, doc.length).startLine, 3);
        assert.strictEqual(extendSelection(3, f, doc.length).endLine, 4);
    });

    test('Selecting block with missing opening bracket 2', () => {
        const doc = `
                2
            )
        `.split('\n');
        function f(i: number) {
            return doc[i];
        }
        assert.strictEqual(extendSelection(1, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(1, f, doc.length).endLine, 1);
        assert.strictEqual(extendSelection(2, f, doc.length).startLine, 2);
        assert.strictEqual(extendSelection(2, f, doc.length).endLine, 2);
    });

    test('Selecting block with missing opening bracket and gap', () => {
        const doc = `

                2
            )
        `.split('\n');
        function f(i: number) {
            return doc[i];
        }
        assert.strictEqual(extendSelection(1, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(1, f, doc.length).endLine, 2);
        assert.strictEqual(extendSelection(2, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(2, f, doc.length).endLine, 2);
        assert.strictEqual(extendSelection(3, f, doc.length).startLine, 3);
        assert.strictEqual(extendSelection(3, f, doc.length).endLine, 3);
    });

    test('Selecting block with missing opening bracket and gap after', () => {
        const doc = `

                2
            )

        `.split('\n');
        function f(i: number) {
            return doc[i];
        }
        assert.strictEqual(extendSelection(1, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(1, f, doc.length).endLine, 2);
        assert.strictEqual(extendSelection(2, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(2, f, doc.length).endLine, 2);
        assert.strictEqual(extendSelection(3, f, doc.length).startLine, 3);
        assert.strictEqual(extendSelection(3, f, doc.length).endLine, 3);
        assert.strictEqual(extendSelection(4, f, doc.length).startLine, 4);
        assert.strictEqual(extendSelection(4, f, doc.length).endLine, 5);
    });

    test('Selecting longer badly-formed block', () => {
        const doc = `
        polys = SpatialPolygonsDataFrame(
            SpatialPolygons(list(
                Polygons(list(
                    Polygon(coords = rbind(c(0, 0)))
                ), ID = '1')),
                SpatialPolygons(list(
                    Polygons(list(
                        Polygon(coords = rbind(c(1,1)))
                    ), ID = '2'))
                )), data = data.frame(id = c(1,2))
        `.split('\n');
        function f(i: number) {
            return doc[i];
        }
        assert.strictEqual(extendSelection(1, f, doc.length).startLine, 1);
        assert.strictEqual(extendSelection(1, f, doc.length).endLine, 1);
    });

    test('Selecting with comments', () => {
        const doc = `
            {
                1
                # }
            }
        `.split('\n');
        function f(i: number) {
            return doc[i];
        }
        assert.strictEqual(extendSelection(1, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(1, f, doc.length).endLine, 4);
        assert.strictEqual(extendSelection(2, f, doc.length).startLine, 2);
        assert.strictEqual(extendSelection(2, f, doc.length).endLine, 2);
        assert.strictEqual(extendSelection(3, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(3, f, doc.length).endLine, 4);
        assert.strictEqual(extendSelection(4, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(4, f, doc.length).endLine, 4);
    });

    test('Selecting multi-line square bracket', () => {
        const doc = `
        a[1
            ]
        `.split('\n');
        function f(i: number) {
            return doc[i];
        }
        assert.strictEqual(extendSelection(1, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(1, f, doc.length).endLine, 2);
        assert.strictEqual(extendSelection(2, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(2, f, doc.length).endLine, 2);
    });

    test('Selecting ggplot plot', () => {
        const doc = `
        ggplot(aes(speed, dist), data = cars) +
            geom_point()
        `.split('\n');
        function f(i: number) {
            return doc[i];
        }
        assert.strictEqual(extendSelection(1, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(1, f, doc.length).endLine, 2);
        assert.strictEqual(extendSelection(2, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(2, f, doc.length).endLine, 2);
    });

    test('Selecting multi-line bracket with pipe', () => {
        const doc = `
        list(x = 1,
            y = 2,
            z = 3) %>%
            print()
        `.split('\n');
        function f(i: number) {
            return doc[i];
        }
        assert.strictEqual(extendSelection(1, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(1, f, doc.length).endLine, 4);
        assert.strictEqual(extendSelection(2, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(2, f, doc.length).endLine, 4);
        assert.strictEqual(extendSelection(3, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(3, f, doc.length).endLine, 4);
        assert.strictEqual(extendSelection(4, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(4, f, doc.length).endLine, 4);
    });

    test('Selecting shorter RStudio comparison', () => {
        const doc = `
        (                     # 1. RStudio and vscode-R send lines 1-9
            {                 # 2. RStudio and vscode-R send lines 1-9
                (             # 3. RStudio and vscode-R send lines 3-7
                    (         # 4. RStudio and vscode-R send lines 3-7
                        1     # 5. RStudio and vscode-R send lines 3-7
                    )         # 6. RStudio and vscode-R send lines 3-7
                )             # 7. RStudio and vscode-R send lines 3-7
            }                 # 8. RStudio and vscode-R send lines 1-9
        )                     # 9. RStudio and vscode-R send lines 1-9
        `.split('\n');
        function f(i: number) {
            return doc[i];
        }
        assert.strictEqual(extendSelection(1, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(1, f, doc.length).endLine, 9);
        assert.strictEqual(extendSelection(2, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(2, f, doc.length).endLine, 9);
        assert.strictEqual(extendSelection(3, f, doc.length).startLine, 3);
        assert.strictEqual(extendSelection(3, f, doc.length).endLine, 7);
        assert.strictEqual(extendSelection(4, f, doc.length).startLine, 3);
        assert.strictEqual(extendSelection(4, f, doc.length).endLine, 7);
        assert.strictEqual(extendSelection(5, f, doc.length).startLine, 3);
        assert.strictEqual(extendSelection(5, f, doc.length).endLine, 7);
        assert.strictEqual(extendSelection(6, f, doc.length).startLine, 3);
        assert.strictEqual(extendSelection(6, f, doc.length).endLine, 7);
        assert.strictEqual(extendSelection(7, f, doc.length).startLine, 3);
        assert.strictEqual(extendSelection(7, f, doc.length).endLine, 7);
        assert.strictEqual(extendSelection(8, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(8, f, doc.length).endLine, 9);
        assert.strictEqual(extendSelection(9, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(9, f, doc.length).endLine, 9);
    });

    test('Selecting single line with double quotes', () => {
        const doc = `
        "hello"
        a + b
        `.split('\n');
        function f(i: number) {
            return doc[i];
        }
        assert.strictEqual(extendSelection(1, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(1, f, doc.length).endLine, 1);
    });

    test('Selecting single line with single quotes', () => {
        const doc = `
        'hello'
        a + b
        `.split('\n');
        function f(i: number) {
            return doc[i];
        }
        assert.strictEqual(extendSelection(1, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(1, f, doc.length).endLine, 1);
    });

    test('Selecting single line with backticks', () => {
        const doc = `
        \`hello\`
        a + b
        `.split('\n');
        function f(i: number) {
            return doc[i];
        }
        assert.strictEqual(extendSelection(1, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(1, f, doc.length).endLine, 1);
    });

    test('Selecting multi-line bracket with unmatched brackets in string', () => {
        const doc = `
        lapply(1:5, function(i) {
            paste0("[[", i)
        })
        `.split('\n');
        function f(i: number) {
            return doc[i];
        }
        assert.strictEqual(extendSelection(1, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(1, f, doc.length).endLine, 3);
        assert.strictEqual(extendSelection(3, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(3, f, doc.length).endLine, 3);
    });

    test('Selecting multi-line call with square bracket function', () => {
        const doc = `
        \`[[\`(
            c(1, 2, 3),
        3
        )
        `.split('\n');
        function f(i: number) {
            return doc[i];
        }
        assert.strictEqual(extendSelection(1, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(1, f, doc.length).endLine, 4);
        assert.strictEqual(extendSelection(4, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(4, f, doc.length).endLine, 4);
    });

    test('Selecting multi-line function definition with unmatched bracket', () => {
        const doc = `
        \`[.test\` <- function(x, i) {
            x[i]
        }
        `.split('\n');
        function f(i: number) {
            return doc[i];
        }
        assert.strictEqual(extendSelection(1, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(1, f, doc.length).endLine, 3);
        assert.strictEqual(extendSelection(3, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(3, f, doc.length).endLine, 3);
    });

    test('Selecting multi-line brackets with mixed quotes', () => {
        const doc = `
        lapply(1:5, function(i) {
            paste0('"', i)
        })
        `.split('\n');
        function f(i: number) {
            return doc[i];
        }
        assert.strictEqual(extendSelection(1, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(1, f, doc.length).endLine, 3);
        assert.strictEqual(extendSelection(3, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(3, f, doc.length).endLine, 3);
    });

    test('Selecting multi-line brackets with pipe and unmatched bracket in string', () => {
        const doc = `
        list(x = 1,
            y = "[") %>%
            print()
        `.split('\n');
        function f(i: number) {
            return doc[i];
        }
        assert.strictEqual(extendSelection(1, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(1, f, doc.length).endLine, 3);
        assert.strictEqual(extendSelection(2, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(2, f, doc.length).endLine, 3);
        assert.strictEqual(extendSelection(3, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(3, f, doc.length).endLine, 3);
    });

    test('Selecting multi-line brackets with escaped quote', () => {
        const doc = `
        lapply(1:5, function(i) {
            paste0("\\"", i)
        })
        `.split('\n');
        function f(i: number) {
            return doc[i];
        }
        assert.strictEqual(extendSelection(1, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(1, f, doc.length).endLine, 3);
        assert.strictEqual(extendSelection(3, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(3, f, doc.length).endLine, 3);
    });

    test('Selecting multi-line brackets with escaped quotes in multi-line string', () => {
        const doc = `
        print("\\"hello
        hello\\""
        )
        `.split('\n');
        function f(i: number) {
            return doc[i];
        }
        assert.strictEqual(extendSelection(1, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(1, f, doc.length).endLine, 3);
        assert.strictEqual(extendSelection(3, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(3, f, doc.length).endLine, 3);
    });

    test('Selecting multi-line brackets with multi-line string and unmatched brackets', () => {
        const doc = `
        print("
            # hello
            [ is a function
            \`[[\` is also a function"
        )
        `.split('\n');
        function f(i: number) {
            return doc[i];
        }
        assert.strictEqual(extendSelection(1, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(1, f, doc.length).endLine, 5);
        assert.strictEqual(extendSelection(5, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(5, f, doc.length).endLine, 5);
    });

    test('Selecting multi-line expression with escaped backtick and ending operator', () => {
        const doc = `
        \`hello\\\`\` +
            1
        `.split('\n');
        function f(i: number) {
            return doc[i];
        }
        assert.strictEqual(extendSelection(1, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(1, f, doc.length).endLine, 2);
        assert.strictEqual(extendSelection(2, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(2, f, doc.length).endLine, 2);
    });

    test('Selecting multi-line expression with comment char in quotes', () => {
        const doc = `
        "a" %>%
        paste("#") %>%
        paste("'#") %>%
        paste("'") %>%
        print() # } #
        `.split('\n');
        function f(i: number) {
            return doc[i];
        }
        assert.strictEqual(extendSelection(1, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(1, f, doc.length).endLine, 5);
        assert.strictEqual(extendSelection(2, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(2, f, doc.length).endLine, 5);
    });

    test('extendSelection ignores commented out pipes - part 1', () => {
        const doc = `
        "a" %>%
            print('a') # %>%
        print("hi there")
        `.split('\n');
        function f(i: number) {
            return doc[i];
        }
        assert.strictEqual(extendSelection(1, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(1, f, doc.length).endLine, 2);
        assert.strictEqual(extendSelection(2, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(2, f, doc.length).endLine, 2);
        assert.strictEqual(extendSelection(3, f, doc.length).startLine, 3);
        assert.strictEqual(extendSelection(3, f, doc.length).endLine, 3);
    });

    test('extendSelection ignores commented out pipes - part 2', () => {
        const doc = `
        "a" %>%
            print('a"inner comment"') # %>%
        print("hi there")
        `.split('\n');
        function f(i: number) {
            return doc[i];
        }
        assert.strictEqual(extendSelection(1, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(1, f, doc.length).endLine, 2);
        assert.strictEqual(extendSelection(2, f, doc.length).startLine, 0);
        assert.strictEqual(extendSelection(2, f, doc.length).endLine, 2);
        assert.strictEqual(extendSelection(3, f, doc.length).startLine, 3);
        assert.strictEqual(extendSelection(3, f, doc.length).endLine, 3);
    });

    // Checks what is selected from each of the given lines.
    const selects = (doc: string[], lines: number[], startLine: number, endLine: number) => {
        for (const line of lines) {
            const selected = extendSelection(line, (i) => doc[i], doc.length);
            assert.deepStrictEqual(selected, { startLine, endLine }, `${line}: ${doc.join('\n')}`);
        }
    };
    // A block whose first line used to look like it ends in an operator and a comment (#2049).
    const block = (...lines: string[]) => ['test_that("works (#123)", {', ...lines, '})'];

    test('a # in a string does not join the first statement of a block to it', () => {
        const doc = block('  x <- f(', '    1', '  )', '  expect_equal(x, 1)');
        selects(doc, [1, 2, 3], 1, 3);
        selects(doc, [4], 4, 4);
        selects(doc, [0, 5], 0, 5);

        const fn = ['f <- function(x, sep = ", #") {', '  # note', '  paste(x,', '    sep)', '}'];
        selects(fn, [1, 2, 3], 1, 3);
        selects(fn, [0, 4], 0, 4);
        selects(block('  if (x == "(#") {', '    a()', '  }', '  b()'), [2], 2, 2);
    });

    test('a { in a string does not open a block', () => {
        // From the first two reviews of #2050.
        selects(['css <- "div > #panel {', '  color: red; }"', 'x <- 1'], [0, 1], 0, 1);
        const js = [
            "js <- 'if (",
            '  document.querySelector("main > #panel")) {',
            '  render();',
            '  resize();',
            "}'",
        ];
        selects(js, [2, 4], 0, 4);
        const css = ["css <- 'svg path,", '  svg [fill="url(#gradient)"] {', "  stroke: red; }'"];
        selects(css, [0, 1, 2], 0, 2);
        selects(["code <- 'x +", '  f(sep = ", #") {', '  a()', '  b()', "}'"], [2], 0, 4);
        selects(['x <- { "div > #panel {', '  color: red;"', '}'], [1], 0, 2);

        // Nor where a string above is still being typed.
        selects(["x <- 'unclosed", ...css], [1], 1, 3);
        selects(["x <- 'unclosed +", ...js], [3], 0, 5);
        // In R Markdown, the quotes in the prose around a chunk do not count.
        const rmd = ["Don't", '```{r}', ...block('  x <- 1'), ...js, '```', "It's done."];
        selects(rmd, [3], 3, 3);
        selects(rmd, [7], 5, 9);
    });

    test('the header of a block is read as R code', () => {
        for (const header of [
            'test_that("escaped \\" (#1)", {',
            'test_that("comment (#1)", { # don\'t',
            'test_that("spaces (#1)", {  \t',
            'test_that(paste("names (#1)", `n"`), {',
            'test_that(r"-(raw (#1) )" )-", {',
            'test_that(r"|bars (#1) \\" " |", {',
            'test_that(r"((#1) " )" %#% r"( " )", {',
        ]) {
            selects([header, '  x <- f(', '    1)', '  y <- 2', '})'], [1, 2], 1, 2);
        }
        selects(['x <-', '  f("a (#1)", {', '    y <- 1', '    z <- 2', '  })'], [2], 2, 2);
        // On the header itself the whole call is sent, also where the old scan misreads it.
        selects(['test_that(r"((#1) " )", {', '  expect_true(TRUE) })'], [0], 0, 1);
    });

    test('code still being typed below a statement does not change it', () => {
        // From the third review of #2050: nor is what is below the block read.
        const doc = [...block('  x <- 1'), 'later <- "'];
        const read: number[] = [];
        extendSelection(1, (i) => (read.push(i), doc[i]), doc.length);
        assert.ok(Math.max(...read) <= 2);
        selects(doc, [1], 1, 1);
        for (const typing of ['  y <- g(', '  y <- "abc']) {
            selects(block('  x <- f(', '    1)', typing), [1, 2], 1, 2);
        }
        // What is being typed does not go on to the end of the block, or to the next quote.
        selects(['if (x == "(#") {', '  if (x)', '    y <- g(', '}'], [1], 1, 1);
        selects(['if (x == "(#") {', '  y <- "abc', '  z <- "a', '  b"', '}'], [1], 1, 1);
        selects(['if (grepl("^# # ", x)) {', '  y <- "', '    "~#"', '}'], [1], 0, 1);
    });

    test('strings and comments do not join the statements of a block', () => {
        // From the fourth and fifth reviews of #2050: the old scan gives up at the raw strings.
        const hash = block('  pattern <- "^#"', '  writeLines(pattern, path)', '  p <- r"(^")"');
        selects(hash, [1], 1, 1);
        selects(hash, [2], 2, 2);
        const raw = block(
            '  quote_pattern <- r"(^")"',
            '  writeLines(quote_pattern, path)',
            '  comment_pattern <- r"(^#\\s*")"',
        );
        for (const line of [1, 2, 3]) {
            selects(raw, [line], line, line);
        }
        // From an outside review.
        const two = block('  s <- "a +', '  b" + r"|"("|"', '  f(s)', '  p <- r"|")" "', '  b|"');
        selects(two, [1, 2], 1, 2);
        selects(two, [4], 4, 5);
        // The old scan can also give up on a line where no statement starts.
        const pipe = ['f <- function(sep = "(#") {', '  c("a', '  b") |> # {', '    nchar()', '}'];
        selects(pipe, [3], 1, 3);
        selects(block('  paste0(r"(a "', '    )") + # {', '    nchar()'), [3], 3, 3);
        const quotes = block("  paste0('a", "  b') + # {", '    f()', "  g('c", "  d')");
        selects(quotes, [3], 3, 3);
    });

    test('a statement in a block goes on where R says it does', () => {
        // From the fifth review of #2050: an `if` without its body, or the body without the `if`,
        // changes what runs. Each of these goes on to a second line, and no further.
        for (const first of [
            'if (grepl("^#", x))',
            'while (grepl("^#", x)) # note',
            'for (i in c("^#", x))',
            'f <- function(x, sep = "(#")',
            'f <- \\(x, sep = "(#")',
            'if (x) y <- "(#" else',
            'x[["(#"]]@',
            'x <- "(#" + # note',
        ]) {
            selects(block(`  ${first}`, '    y', '  z <- 1'), [1, 2], 1, 2);
        }
        selects(block('  x <- "a', '  b"', '  z <- 1'), [1], 1, 2);
        selects(block('  repeat', '    break', '  z <- 1'), [1], 1, 2);
        selects(block('  for (`a (#1)` in', '    y', '  ) f(x)', '  z <- 1'), [1, 2, 3], 1, 3);

        // From the sixth review of #2050: a body in parentheses is not another header.
        for (const whole of ['f <- function(x) (x + 1)', 'if (x) (y)', 'for (i in x) (y)']) {
            const doc = block(`  ${whole}`, '  writeLines("a", path)', '  p <- r"(^")"');
            for (const line of [1, 2, 3]) {
                selects(doc, [line], line, line);
            }
        }

        // A `{` in a comment can also mislead the old scan, without a block.
        selects(['x <- r"[(#"]" # {', 'if (x)', '  y', 'z <- 1'], [1], 1, 2);

        // An `else` belongs to the `if` above, but not a name that begins with it.
        const braces = ['  if (x == "(#") {', '    a()', '  }', '', '  # note', '  else b()'];
        selects(block(...braces, '  z <- r"(^")"'), [1, 3], 1, 6);
        for (const [next, endLine] of [
            ['else b()', 2],
            ['else.x <- 1', 1],
            ['else\u00e9 <- 1', 1],
        ] as const) {
            selects(block('  if (grepl("^#", x)) a()', `  ${next}`), [1], 1, endLine);
        }
    });

    test('a long statement is not read again for each of its lines', () => {
        const repeat = (...lines: string[]) => Array.from({ length: 200 }, () => lines).flat();
        const readsPerLine = (doc: string[], line: number) => {
            let reads = 0;
            extendSelection(line, (i) => (reads++, doc[i]), doc.length);
            return reads / doc.length;
        };
        // From an outside review: the old scan gives up at the `g(`, so these are read further.
        const string = block('  x <- paste("a,', ...repeat('    a,'), '  ", b)', '  y <- g(');
        selects(string, [1], 1, 202);
        assert.ok(readsPerLine(string, 1) < 3);
        const elseIf = block('  if (a)', '    1', ...repeat('  else if (b)', '    2'), '  y <- g(');
        selects(elseIf, [1], 1, 402);
        assert.ok(readsPerLine(elseIf, 1) < 3);
        // Where the old scan is not misled, its lines are read once.
        assert.ok(readsPerLine(block(...repeat('  x <- 1')), 201) < 1.1);
        assert.ok(readsPerLine([...repeat('x |>'), 'f()'], 100) < 1.1);
        // From the sixth review of #2050: where no statement in a block has the line, what is below
        // is not read to look for one.
        const js = ["js <- 'if (", '  f("main > #panel")) {', '  render();', "}'"];
        const pipe = block('  c("a', '  b") + # {', '    f()');
        for (const [doc, line, startLine] of [
            [js, 2, 0],
            [pipe, 3, 3],
        ] as const) {
            const longer = [...doc, ...repeat('x <- 1')];
            selects(longer, [line], startLine, 3);
            assert.ok(readsPerLine(longer, line) < 0.1);
        }
    });
});
