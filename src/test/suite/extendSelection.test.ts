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

    const select = (doc: string[], line: number) =>
        extendSelection(line, (i) => doc[i], doc.length);

    test('a # inside a string does not join a line ending in { to the next one', () => {
        // #2049: the strings below put `(` or `,` before a `#`, which used to look like an
        // operator followed by a comment, so the first statement of the block selected the
        // whole block.
        const testThat = `
        test_that("works (#6183)", {
          x <- f(
            1
          )
          expect_equal(x, 1)
        })
        `.split('\n');
        for (const line of [2, 3, 4]) {
            assert.deepStrictEqual(select(testThat, line), { startLine: 2, endLine: 4 });
        }
        assert.deepStrictEqual(select(testThat, 5), { startLine: 5, endLine: 5 });
        for (const line of [1, 6]) {
            assert.deepStrictEqual(select(testThat, line), { startLine: 0, endLine: 6 });
        }

        const fn = `
        f <- function(x, sep = ", #") {
          paste(x,
                sep = sep)
        }
        `.split('\n');
        for (const line of [2, 3]) {
            assert.deepStrictEqual(select(fn, line), { startLine: 2, endLine: 3 });
        }
        for (const line of [1, 4]) {
            assert.deepStrictEqual(select(fn, line), { startLine: 0, endLine: 4 });
        }
    });

    test('a { inside a string that continues on the next line does not end the line', () => {
        // From the review of #2050: this `{` belongs to the string, so both lines are sent.
        const css = `
        css <- "div > #panel {
          color: red; }"
        x <- 1
        `.split('\n');
        for (const line of [1, 2]) {
            assert.deepStrictEqual(select(css, line), { startLine: 0, endLine: 2 });
        }
        assert.deepStrictEqual(select(css, 3), { startLine: 3, endLine: 3 });
    });

    test('a { inside a string that opened on an earlier line does not end the line', () => {
        // From the second review of #2050: read on its own, the second line of each string looks
        // like code ending in a block's `{`, because of the inner double quotes.
        const js = `
        js <- 'if (
          document.querySelector("main > #panel")) {
          render();
        }'
        `.split('\n');
        for (const line of [3, 4]) {
            assert.deepStrictEqual(select(js, line), { startLine: 0, endLine: 4 });
        }

        const css = `
        css <- 'svg path,
          svg [fill="url(#gradient)"] {
          stroke: red; }'
        `.split('\n');
        for (const line of [1, 2, 3]) {
            assert.deepStrictEqual(select(css, line), { startLine: 0, endLine: 3 });
        }
    });

    test('a { that opens a block is read past escapes, raw strings, comments, %op% and backticks', () => {
        // The first statement of each block runs on its own. Each case needs the reading of
        // strings that it names: without it the `{` looks like part of a string and the whole
        // block is selected.
        const doc = `
        test_that("escaped \\" (#1)", {
          a <- 1
        })
        test_that(r"-(raw (#2) )" )-", {
          b <- 2
        })
        test_that("comment (#3)", { # don't
          c <- 3
        })
        test_that(paste("names (#4)", \`n"\`), {
          d <- 4
        })
        test_that("spaces (#5)", {  \t
          e <- 5
        })
        test_that(r"|bars (#6) \\" " |", {
          f <- 6
        })
        test_that(r"((#7) " )" %#% r"( " )", {
          g <- 7
        })
        `.split('\n');
        for (const line of [2, 5, 8, 11, 14, 17, 20]) {
            assert.deepStrictEqual(select(doc, line), { startLine: line, endLine: line });
        }

        // On the line with the `{` itself, the whole call is still sent, also where the old scan
        // misreads a raw string.
        const raw = ['test_that(r"((#1) " )", {', '  expect_true(TRUE) })'];
        assert.deepStrictEqual(select(raw, 0), { startLine: 0, endLine: 1 });
    });

    test('a line that only looks like it ends in a block { is still continued', () => {
        // The `{` at the end of the first line is inside a string that opens after the block's `{`.
        const inString = ['x <- { "div > #panel {', '  color: red;"', '}'];
        assert.deepStrictEqual(select(inString, 1), { startLine: 0, endLine: 2 });

        // While the first line is being typed, the statement below is still read from its own
        // first line, so the `{` stays in its string and the line is continued as before.
        const typing = `
        x <- 'unclosed
        css <- 'svg path,
          svg [fill="url(#gradient)"] {
          stroke: red; }'
        `.split('\n');
        assert.deepStrictEqual(select(typing, 2), { startLine: 2, endLine: 4 });

        // Also when the line being typed is joined to the statement below by an operator.
        const joined = [
            "x <- 'unclosed +",
            "js <- 'if (",
            '  document.querySelector("main > #panel")) {',
            '  render();',
            "}'",
        ];
        assert.deepStrictEqual(select(joined, 3), { startLine: 0, endLine: 4 });

        // And when, read from the line being typed, the `{` is in a comment.
        const comment = [
            'x <- "unclosed +',
            "js <- 'if (",
            '  document.querySelector("main > #panel")) {',
            '  render();',
            "}' # don't",
        ];
        assert.deepStrictEqual(select(comment, 3), { startLine: 0, endLine: 4 });
    });

    test('code still being typed elsewhere does not change whether a { opens a block', () => {
        // From the third review of #2050: a string left open below the test does not bring back
        // the whole call.
        const below = `
        test_that("works (#6183)", {
          x <- 1
        })
        later <- "
        `.split('\n');
        assert.deepStrictEqual(select(below, 2), { startLine: 2, endLine: 2 });
        // It is not even read.
        const read: number[] = [];
        extendSelection(2, (i) => (read.push(i), below[i]), below.length);
        assert.ok(Math.max(...read) <= 3);

        // Nor does a call or a string still being typed later in the same test.
        for (const typing of ['y <- g(', 'y <- "abc']) {
            const inside = [
                'test_that("works (#6183)", {',
                '  x <- f(',
                '    1)',
                `  ${typing}`,
                '})',
            ];
            for (const line of [1, 2]) {
                assert.deepStrictEqual(select(inside, line), { startLine: 1, endLine: 2 });
            }
        }
    });

    test('a # in a string closed on its line does not join the next statement to it', () => {
        // From the fourth review of #2050: the old scan gives up at the raw string, and the second
        // one read `^#"` as an operator followed by a comment, so `writeLines()` was sent as well.
        const doc = `
        path <- tempfile()

        test_that("works (#123)", {
          pattern <- "^#"
          writeLines(pattern, path)
          quote_pattern <- r"(^")"
        })

        test_that("works (#124)", {
          total <- 1 + # an operator before a comment still continues the line
            2
          quote_pattern <- r"(^")"
        })
        `.split('\n');
        for (const line of [4, 5]) {
            assert.deepStrictEqual(select(doc, line), { startLine: line, endLine: line });
        }
        for (const line of [10, 11]) {
            assert.deepStrictEqual(select(doc, line), { startLine: 10, endLine: 11 });
        }

        // The same where the old scan does not give up, as in testthat's R/verify-output.R.
        const header = [
            'if (grepl("^# # ", first)) {',
            '  header <- gsub("^# # ", "", first)',
            '  lines <- lines[-1]',
            '}',
        ];
        for (const line of [1, 2]) {
            assert.deepStrictEqual(select(header, line), { startLine: line, endLine: line });
        }

        // Read as R code, the quotes inside a raw string do not open a string.
        const raw = [
            'test_that("case 1), #1", {',
            '  pattern <- r"|^# " |"',
            '  writeLines(pattern, path)',
            '})',
        ];
        for (const line of [1, 2]) {
            assert.deepStrictEqual(select(raw, line), { startLine: line, endLine: line });
        }

        // A line that ends inside a string is still continued, and so is one that ends in an
        // operator before a comment, also after a string that began on an earlier line.
        const open = [
            'test_that("works (#123)", {',
            '  x <- y +',
            '    "div > #panel {',
            '    color: red; }"',
            '  quote_pattern <- r"(^")"',
            '})',
            'test_that("works (#124)", {',
            "  css <- 'svg path,",
            '    svg [fill="url(#gradient)"]',
            "    stroke: red;'",
            '})',
            'test_that("works (#125)", {',
            "  paste0('a",
            "  b') |> # don't strip",
            '    nchar()',
            '})',
        ];
        for (const line of [1, 2]) {
            assert.deepStrictEqual(select(open, line), { startLine: 1, endLine: 3 });
        }
        for (const line of [7, 8]) {
            assert.deepStrictEqual(select(open, line), { startLine: 7, endLine: 9 });
        }
        assert.deepStrictEqual(select(open, 12), { startLine: 12, endLine: 14 });
    });

    test('a { reached by matching brackets does not make the selection start again', () => {
        // From an outside review: with the cursor on `} else` or `}) |>`, the old scan reaches the
        // `{` by matching brackets, not because of the `#`, and selecting again cut the string.
        const elseString = [
            'if (grepl("^# # ", x)) {',
            '  a <- 1',
            "} else css <- 'svg path,",
            '  svg [fill="url(#gradient)"]',
            "  stroke: red;'",
        ];
        assert.deepStrictEqual(select(elseString, 2), { startLine: 0, endLine: 4 });

        const pipe = [
            'test_that("works (#123)", {',
            '  x <- 1',
            '}) |>',
            "  paste('a",
            "  b') |> # don't strip",
            '  nchar()',
        ];
        assert.deepStrictEqual(select(pipe, 2), { startLine: 0, endLine: 5 });
        // Nor are its lines read again, or those of a statement with no `{`.
        for (const doc of [pipe, ['x <- a +', '  b +', '  c']]) {
            const read: number[] = [];
            extendSelection(2, (i) => (read.push(i), doc[i]), doc.length);
            assert.ok(read.length <= doc.length);
        }
    });

    test('brackets in a raw string do not join the statements of a block', () => {
        // From the fifth review of #2050: the last assignment also sent the two lines above it,
        // because the second scan matched the `)` in its raw string with the `(` in the first one.
        const doc = [
            'test_that("parses quoted comments (#123)", {',
            '  quote_pattern <- r"(^")"',
            '  writeLines(quote_pattern, path)',
            String.raw`  comment_pattern <- r"(^#\s*")"`,
            '})',
        ];
        for (const line of [1, 2, 3]) {
            assert.deepStrictEqual(select(doc, line), { startLine: line, endLine: line });
        }

        // A call is read to its end where the old scan gives up inside it, and no further.
        const call = [
            'test_that("works (#123)", {',
            '  x <- c(',
            '    r"(^")",',
            '    r"(#")"',
            '  )',
            '  writeLines(x, path)',
            '})',
        ];
        for (const line of [1, 4]) {
            assert.deepStrictEqual(select(call, line), { startLine: 1, endLine: 4 });
        }
        assert.deepStrictEqual(select(call, 5), { startLine: 5, endLine: 5 });

        // Nor when it begins with a string that goes on to the next line.
        const string = [
            'test_that("case 1), #1", {',
            '  if (x == "it\'s (#1") {',
            '    paste0(r"(a "',
            '      b (#1) {',
            '      )") |>',
            '      nchar()',
            '    f("\\"!#", `a (#1)`)',
            "    css <- '",
            "    '",
            '  }',
            '})',
        ];
        assert.deepStrictEqual(select(string, 2), { startLine: 2, endLine: 5 });

        // Also upward, from the `})` where the old scan gives up above it.
        const above = [
            'test_that("works (#123)", {',
            '  css <- r"(a "',
            '    b (#1) {',
            '    )"',
            '  z <- "(#1)" %"% b # {',
            '  y <- a %in% r"({")"',
            '})',
        ];
        assert.deepStrictEqual(select(above, 6), { startLine: 0, endLine: 6 });

        // From an outside review: nor where the cursor is on a string that goes on to the next
        // line, and one above it does too.
        const twoStrings = [
            'test_that("works (#123)", {',
            '  s <- "a +',
            '  b" + r"|"("|"',
            '  writeLines(s, path)',
            '  comment_pattern <- r"|")" "',
            '  b|"',
            '})',
        ];
        assert.deepStrictEqual(select(twoStrings, 4), { startLine: 4, endLine: 4 });
    });

    test('a string still being typed in a block does not change its other statements', () => {
        const above = [
            'if (grepl("^#", x)) {',
            '  paste0("div > #panel {',
            '    color: red; }") +',
            '    nchar()',
            "  y <- f('",
            '}',
        ];
        for (const line of [1, 2, 3]) {
            assert.deepStrictEqual(select(above, line), { startLine: 1, endLine: 3 });
        }
        // Nor is its line joined to those below, up to the next quote.
        const typing = [
            'test_that("case 1), #1", {',
            '  while (x)',
            '    x <- "',
            '  next_call() # 5" wide',
            '})',
        ];
        assert.deepStrictEqual(select(typing, 1), { startLine: 1, endLine: 2 });
        // Or the statement cut short, where it began with a string that did end.
        const body = [
            'test_that("works (#123)", {',
            '  if (grepl("^#", "a',
            '  b"))',
            '    y <- "abc',
            '  writeLines(x, path)',
            '})',
        ];
        assert.deepStrictEqual(select(body, 1), { startLine: 1, endLine: 3 });
    });

    test('a long statement is not read again for each of its lines', () => {
        const repeat = (...lines: string[]) => Array.from({ length: 200 }, () => lines).flat();
        // Selects from line 1 to endLine, and returns how often each line was read on average.
        const readsOf = (doc: string[], line: number, endLine: number) => {
            let reads = 0;
            const selected = extendSelection(line, (i) => (reads++, doc[i]), doc.length);
            assert.deepStrictEqual(selected, { startLine: 1, endLine });
            return reads / doc.length;
        };

        // From an outside review: the call being typed at the end makes the old scan give up, so
        // the statement is read on from the cursor.
        for (const statement of [
            ['  sql <- paste("a,', ...repeat('    a,'), '  ", b)'],
            ['  if (a)', '    1', ...repeat('  else if (b)', '    2')],
            ['  if (a) {', '    1', '  }', ...repeat('  else if (b) {', '    2', '  }')],
            [...repeat('  if (a)'), '    1'],
        ]) {
            const doc = ['test_that("works (#123)", {', ...statement, '  y <- g(', '})'];
            assert.ok(readsOf(doc, 1, statement.length) < 4);
        }

        // Nor are the lines below read as R code where the old scan takes a quote in a raw string
        // for one that opens a string, and goes through them all.
        const below = repeat('z <- 1');
        const inElse = [
            'test_that("works (#123)", {',
            '  if (x) {',
            '    a <- 1',
            '  }',
            '  else {',
            '    if (y) {',
            '      z <- r"{:# " }"',
            '    }',
            '  }',
            '})',
            ...below,
        ];
        assert.ok(readsOf(inElse, 1, 8) < 1.5);
        const twoLines = [
            'test_that("works (#123)", {',
            '  if (x) {',
            '    a()',
            '  } else {',
            '    r"|a "',
            '    |"',
            '  }',
            '})',
            ...below,
        ];
        assert.ok(readsOf(twoLines, 3, 6) < 2.5);
    });

    test('a statement in a block goes on where R says it does', () => {
        // From the fifth review of #2050: the `)` that closes the condition does not end the `if`,
        // so its body must not run on its own.
        const headers = [
            'if (grepl("^#", x))',
            'while (grepl("^#", x)) # note',
            'for (i in c("^#", x))',
            'f <- function(x, sep = "(#")',
            'f <- \\(x, sep = "(#")',
            'if (x) y <- "(#" else',
            'x[["(#"]]@',
        ];
        for (const header of headers) {
            const doc = [
                'test_that("works (#123)", {',
                `  ${header}`,
                '    writeLines(x, path)',
                '  z <- 1',
                '})',
            ];
            for (const line of [1, 2]) {
                assert.deepStrictEqual(select(doc, line), { startLine: 1, endLine: 2 }, header);
            }
        }

        const loop = ['test_that("works (#123)", {', '  repeat', '    break', '})'];
        assert.deepStrictEqual(select(loop, 1), { startLine: 1, endLine: 2 });

        // From an outside review: the lines between the brackets of a header or an index.
        for (const [open, close] of [
            ['for (`a (#1)` in', ') f(x)'],
            ['x[["(#"]][', '] <- 2'],
        ]) {
            const doc = ['test_that("works (#123)", {', `  ${open}`, '    y', `  ${close}`, '})'];
            for (const line of [1, 2, 3]) {
                assert.deepStrictEqual(select(doc, line), { startLine: 1, endLine: 3 }, open);
            }
        }

        // An `else` goes on, but not a name that begins with it.
        for (const [next, endLine] of [
            ['else b()', 2],
            ['else.x <- 1', 1],
            ['else\u00e9 <- 1', 1],
        ] as const) {
            const doc = [
                'test_that("works (#123)", {',
                '  if (grepl("^#", x)) a()',
                `  ${next}`,
                '})',
            ];
            assert.deepStrictEqual(select(doc, 1), { startLine: 1, endLine }, next);
        }

        // Nor does a `}` with its `else` below end the `if`, also where the old scan gives up at
        // the raw string.
        for (const last of ['  z <- 1', '  z <- r"(^")"']) {
            const doc = [
                'test_that("works (#123)", {',
                '  if (x) {',
                '    a()',
                '  }',
                '',
                '  # note',
                '  else b()',
                last,
                '})',
            ];
            for (const line of [1, 3]) {
                assert.deepStrictEqual(select(doc, line), { startLine: 1, endLine: 6 });
            }
        }
    });

    test('in R Markdown the prose and fences around a chunk are not read as R code', () => {
        const rmd = [
            "Don't forget this!",
            '```{r}',
            'test_that("works (#6183)", {',
            '  x <- 1',
            '})',
            "js <- 'if (",
            '  document.querySelector("main > #panel")) {',
            '  render();',
            "}'",
            '```',
            "It's done.",
        ];
        assert.deepStrictEqual(select(rmd, 3), { startLine: 3, endLine: 3 });
        assert.deepStrictEqual(select(rmd, 7), { startLine: 5, endLine: 8 });
    });
});
