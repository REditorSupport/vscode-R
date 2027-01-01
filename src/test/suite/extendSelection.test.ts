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

    test('Selecting multi-line string from its first line', () => {
        const doc = ['x <- "', 'a', '"', 'y <- 1'];
        function f(i: number) { return doc[i]; }
        assert.deepStrictEqual(extendSelection(0, f, doc.length), { startLine: 0, endLine: 2 });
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

    // Checks what is selected from each of the given lines: by default, that line only.
    const selects = (doc: string[], lines: number[], startLine?: number, endLine = startLine) => {
        for (const line of lines) {
            const selected = extendSelection(line, (i) => doc[i], doc.length);
            const expected = { startLine: startLine ?? line, endLine: endLine ?? line };
            assert.deepStrictEqual(selected, expected, `${line}: ${doc.join('\n')}`);
        }
    };
    // A block whose first line used to look like it ends in an operator and a comment (#2049).
    const block = (...lines: string[]) => ['test_that("works (#123)", {', ...lines, '})'];
    const js = ["js <- 'if (", '  document.querySelector("main > #panel")) {', '  render();', "}'"];

    test('a # in a string does not join the first statement of a block to it', () => {
        const doc = block('  x <- f(', '    1', '  )', '  expect_equal(x, 1)');
        selects(doc, [1, 2, 3], 1, 3);
        selects(doc, [4]);
        selects(doc, [0, 5], 0, 5);

        const fn = ['f <- function(x, sep = ", #") {', '  # note', '  paste(x,', '    sep)', '}'];
        selects(fn, [1, 2, 3], 1, 3);
        selects(fn, [0, 4], 0, 4);
        selects(block('  if (x == "(#") {', '    a()', '  }', '  b()'), [2]);
        selects(['x <-', '  f("a (#1)", {', '    y <- 1', '    z <- 2', '  })'], [2]);
        for (const header of [
            'test_that("escaped \\" (#1)", {',
            'test_that("comment (#1)", { # don\'t',
            'test_that("spaces (#1)", {  \t',
            'test_that(paste("names (#1)", `n"`), {',
            'test_that(r"|bars (#1) \\" " |", {',
            'test_that(r"((#1) " )" %#% r"( " )", {',
        ]) {
            selects([header, '  x <- f(', '    1)', '  y <- 2', '})'], [1, 2], 1, 2);
        }
        // From the third review of #2050: code still being typed below the block changes nothing.
        selects([...block('  x <- 1'), 'later <- "'], [1]);
    });

    test('a { in a string or a comment does not open a block', () => {
        // From the first two reviews of #2050.
        selects(['css <- "div > #panel {', '  color: red; }"', 'x <- 1'], [0, 1], 0, 1);
        selects(js, [2, 3], 0, 3);
        const css = ["css <- 'svg path,", '  svg [fill="url(#gradient)"] {', "  stroke: red; }'"];
        selects(css, [0, 1, 2], 0, 2);
        selects(["code <- 'x +", '  f(sep = ", #") {', '  a()', '  b()', "}'"], [2], 0, 4);
        selects(['x <- { "div > #panel {', '  color: red;"', '}'], [1], 0, 2);
        // Nor where a string or a call above is still being typed.
        selects(["x <- 'unclosed", ...css], [1], 1, 3);
        selects(["x <- 'unclosed +", ...js], [3], 0, 4);
        const call = ['f <- function(sep = ", #") {', '  (', '  x <- r"({")"', '}', 'g("}", { # {'];
        selects(call, [2], 0, 4);
        // In R Markdown, the quotes in the prose around a chunk do not count.
        const rmd = ["Don't", '```{r}', ...block('  x <- 1'), ...js, '```', "It's done."];
        selects(rmd, [3]);
        selects(rmd, [7], 5, 8);
        // From an outside review: the body of an `if` is not a block here.
        selects(['{', '  if', '    (x == r"(^#")") # {', '    y', '}'], [3], 2, 4);
    });

    test('strings and comments do not join the statements of a block', () => {
        // From the fourth, fifth and sixth reviews of #2050.
        const write = '  writeLines(p, path)';
        selects(block('  p <- "^#"', write, '  q <- r"(^")"'), [1, 2, 3]);
        selects(block('  p <- r"(^")"', write, '  q <- r"(^#\\s*")"'), [1, 2, 3]);
        selects(block('  f <- function(x) (x + 1)', write, '  q <- r"(^")"'), [1, 2, 3]);
        // The same where the old scan does not give up.
        selects(block('  p <- "^#"', write), [1, 2]);
        selects(block('  p <- r"-(a)"-#")-"', write), [1, 2]);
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
        selects(block('  repeat', '    y', '  z <- 1'), [1], 1, 2);
        selects(block('  for (`a (#1)` in', '    y', '  ) f(x)', '  z <- 1'), [1, 2, 3], 1, 3);
        // From the sixth review of #2050: a body in parentheses is not another header.
        for (const whole of ['f <- function(x) (x + 1)', 'if (x) (y)', 'for (i in x) (y)']) {
            selects(block(`  ${whole}`, '  writeLines("a", path)'), [1, 2]);
        }
        // An `else` belongs to the `if` above, but not a name that begins with it.
        const braces = ['  if (x == "(#") {', '    a()', '  }', '', '  # note', '  else b()'];
        selects(block(...braces, '  z <- 1'), [1, 3], 1, 6);
        selects(block('  if (grepl("^#", x)) a()', '  else b()'), [1], 1, 2);
        selects(block('  if (grepl("^#", x)) a()', '  else.x <- 1'), [1]);
        selects(block('  if (grepl("^#", x)) a()', '  else\u00e9 <- 1'), [1]);
    });

    test('nothing outside the old selection is read or selected', () => {
        const readsOf = (doc: string[], line: number) => {
            const read: number[] = [];
            extendSelection(line, (i) => (read.push(i), doc[i]), doc.length);
            return read;
        };
        const below = Array.from({ length: 200 }, () => 'x <- 1');
        // From the third and sixth reviews of #2050, and with a string still being typed.
        assert.ok(Math.max(...readsOf([...block('  x <- 1'), ...below], 1)) <= 2);
        assert.ok(Math.max(...readsOf([...js, ...below], 2)) <= 3);
        assert.ok(Math.max(...readsOf([...block('  x <- "a'), ...below], 1)) <= 2);
        // From an outside review: the end of this string looks like the start of another one.
        const code = ["s <- '", '  f("(#1)", {', '    x <- c(', '      1,', "'", "x <- ')+#'", 'y'];
        selects(code, [3, 4], 1, 4);
        // Where the old scan is not misled, its lines are read once.
        assert.ok(readsOf(block(...below), 201).length < 210);
        assert.ok(readsOf([...below.map(() => 'x |>'), 'f()'], 100).length < 210);
    });
});
